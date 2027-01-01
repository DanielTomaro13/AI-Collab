# AI-Collab API & SSE Reference

AI-Collab exposes a JSON REST API and a thread-scoped Server-Sent Events (SSE) stream from `http://127.0.0.1:8787` (or `https://<your-mac>.<your-tailnet>.ts.net` via Tailscale Serve).

---

## 1. Authentication & Request Guards

| Surface | Required Credentials |
| :--- | :--- |
| `GET /api/health` | **Unauthenticated** — returns `{ "status": "ok" }` only (zero host/version/provider metadata). |
| `GET /api/auth/status`, `POST /api/auth/pair` | Layer 1 Tailscale identity (`Tailscale-User-Login` matching `TAILSCALE_ALLOWED_LOGINS`) when accessed via Tailscale Serve, or loopback in local dev. |
| All other `/api/*` endpoints | **Dual-Layer Auth (AND):** valid `Tailscale-User-Login` (on Tailscale loopback) **AND** `__Host-ai_collab_session` cookie. The Mac companion CLI (`bin/ai-collab`) authenticates on loopback with the **`X-AI-Collab-CLI-Token`** header (value from `data/cli-token`), not `Authorization: Bearer`. |
| `POST /api/shortcuts/ask` | Layer 1 Tailscale identity **AND** `Authorization: Bearer <scoped-automation-token>` with scope `shortcuts:ask`. Scoped tokens **cannot** access any other endpoint (no admin, export, settings, or token management). |

### Universal HTTP Guards
- **Funnel Fail-Safe:** Any request with `Tailscale-Funnel-Request` is rejected with `403` (`TAILSCALE_FUNNEL_BLOCKED`).
- **Host / Origin / CSRF Checks:** Validates `Host` against `ALLOWED_HOSTS` (plus `127.0.0.1:<PORT>` / `localhost:<PORT>`) and checks `Origin` / `Sec-Fetch-Site` on mutating requests (`FORBIDDEN_HOST`, `CSRF_REJECTED`).
- **JSON only:** `POST`, `PUT`, and `PATCH` need the header `Content-Type: application/json`, also when the body is empty. So does a `DELETE` that has a body. Otherwise the answer is `415` (`CSRF_REJECTED`). `/api/shortcuts/*` is exempt. The one route that takes a file as it is, `POST /api/threads/:id/machine/files`, needs `application/octet-stream` instead.
- **Body Size Cap:** `256 KB` default limit via Hono `bodyLimit`, and `8 MB` for `POST /api/threads/:id/runs`, `.../waiting`, and `.../workflows`, which carry pictures and files. A file for a workspace can have `25 MB`. A larger body gets `413` (`VALIDATION_ERROR`).
- **Caching & compression:** API answers carry `Cache-Control: no-store`. JSON from 2 KB on and the files of the app are sent with gzip to clients that accept it. Event streams are never compressed.

---

## 2. Complete REST Endpoint Reference

### Health & Providers

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | Unauthenticated liveness probe. | `200` `{ "status": "ok" }` |
| `GET` | `/api/providers/health` | Authenticated health, auth status, capabilities, and circuit-breaker state for all providers. Query: `?refresh=1` forces a refresh, and looks at the owner's computers of linked AIs. `linked` is there only when something was linked: `ais` are the linked AIs (name, short name, place, models, price, state, but no address with its port, and no key), `gone` the names of removed ones. `providers` has only the four built-in agents, so older apps read it as before. | `200` `{ "providers": ProviderHealth[], "linked"?: { "ais": LinkedView[], "gone": GoneAi[] } }` (`src/shared/linked.ts`) |
| `PATCH` | `/api/linked/:id` | Switches a linked AI on or off. Nothing else about it can be changed through the API; that is done on the Mac with `npm run ais`. | Body: `{ isOn }` → `200` `{ linked: LinkedView }`; `400` for any other field, `404` when it was removed, `409 AI_NOT_LINKED` when it is not linked on this Mac or was not tested yet |
| `POST` | `/api/providers/:id/reset` | Resets a provider circuit breaker (`antigravity` \| `claude` \| `grok` \| `codex`, or the id of a linked AI) and returns refreshed health. The app calls it from **I've logged in, try again**, from **Try again** when a linked AI has no credit left, and from **Check again** under **Your AIs** when one has no credit left or does not answer. | `200` `{ ok: true, health }`, for a linked AI `{ ok: true, linked: LinkedView }` |
| `GET` | `/api/access` | The owner's limits per agent, what each agent supports the way it is reached now, and the registered project folders with `changes`, which says whether suggested changes are allowed there (names only, never paths). Linked AIs are in a list of their own, `linked`. No route opens a folder for changes; that is done on the Mac with `npm run projects`. | `200` `AccessOverview` |
| `PUT` | `/api/access/:provider` | Changes the owner's limits for one agent. | Body: `{ web?, files?, changes? }`, at least one → `200` `AccessOverview`; `422` for `web: true` of a linked AI |
| `GET` | `/api/usage` | How much of each subscription is used. `utilization` is 0 to 1, or null. `?refresh=1` first asks the CLIs that support it, at most once per five minutes each. Agents that are not set up are left out. Linked AIs are in `linked`, with the same fields. | `200` `{ providers: [{ provider, windows: [{ key, label, utilization, resetsAtMs, updatedAt }], last7Days, canRefresh, note? }] }` |
| `GET` | `/api/workload` | Who worked on what, and how much. Linked AIs are in `linked`, with the same fields as `agents`. `?days=1`, `7` (default) or `30` covers the last days, today included, in the server's time zone; `?threadId=` covers one conversation instead. Working time comes from `latency_ms`, which starts when the agent got a free place; a step that waits for one, or never got one, does not count. In `now`, such a step has the state `queued` and `startedAt: null`, and a step whose agent waits for your yes to something in a connection has `waitsForYes: true`. That wait does not count as working time either; `waitedMs` says how long it was so far. Steps of one agent that overlap count once, and a step that is going on counts until now. `now` lists every run that is going on, in all conversations, with `agentCount`, the number of agents that take part. `400` for other values, `404` for an unknown conversation. | `200` `WorkloadOverview` (`src/shared/workload.ts`): `{ since, now: ActiveRun[], agents: AgentWork[], days: [{ day, workingMs }], shares }` |
| `GET` | `/api/workload/jobs` | What one agent did lately, newest first: `?agent=`, and `?limit=` from 5 (default) to 20. The same steps count as above, and neither the wait for a free place nor the wait for the owner's yes is in `workingMs`. `status` is `interrupted` for one that a restart left open. `byItself` is the title of the scheduled task or workflow when nobody was there for it, otherwise `null`. `machineMs` is there when something ran in the workspace of the conversation, and says for how long. | `200` `{ jobs: AgentJob[] }` (`src/shared/workload.ts`); `400` for other values |
| `PUT` | `/api/workload/share/:provider` | How much work an agent should get when Auto or a team plan chooses. | Body: `{ share: "less" \| "normal" \| "more" }` → `200` `{ shares }` |

### Auth, Pairing & Sessions

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/auth/status` | Returns current authentication state and Tailscale identity info. `accessEnded` is present when `authenticated` is `false`: `"revoked"` when the owner removed this device (the answer then also asks the browser to clear what the app stored), `"expired"` after 30 days, otherwise `null`. | `200` `{ authenticated, pairingRequired, devNoAuth, tailscaleLogin, tailscaleUser, sessionId, deviceLabel, accessEnded?, publicUrl?, tailscaleOrigin? }` |
| `POST` | `/api/auth/pair/create` | Creates a single-use QR fragment offer + manual PIN, valid for 5 minutes. An earlier offer stops working. | `201` `{ qrUrl, pin, expiresAt }` |
| `POST` | `/api/auth/pair-code` | Alias of `POST /api/auth/pair/create`. | `201` `{ qrUrl, pin, expiresAt }` |
| `POST` | `/api/auth/pair` | Exchanges a single-use QR `token` or manual `pin` for a `__Host-ai_collab_session` cookie. Over plain HTTP on the Mac itself it is `ai_collab_session` without `Secure`, because Safari does not keep the other one there. Locks after 5 failed attempts, and refuses more than 15 attempts from one address or 40 in total within 5 minutes (`429 AUTH_PIN_LOCKED`). | Body: `{ token?, pin?, deviceLabel? }` → `200` `{ ok: true, sessionId, deviceLabel, expiresAt }` + `Set-Cookie` |
| `GET` | `/api/auth/sessions` | Lists active paired devices/sessions. `tasks` is the number of scheduled tasks that pause when the device is signed out, and is missing when there are none. | `200` `{ "sessions": SessionItem[] }` |
| `DELETE` | `/api/auth/sessions/:id` | Revokes a single session, immediately tears down its active SSE streams, ends its notifications and its right to say yes for connections, and pauses the scheduled tasks that were switched on with it. | `200` `{ ok: true, revoked }` |
| `DELETE` | `/api/auth/sessions` | Revokes **all** sessions, tears down all SSE streams, and ends all notifications. | `200` `{ ok: true, revokedCount }` |
| `POST` | `/api/auth/sessions/revoke-all` | Alias of `DELETE /api/auth/sessions`. | `200` `{ ok: true, revokedCount }` |
| `POST` | `/api/auth/logout` | Logs out the current session and clears the session cookie (PWA also wipes IndexedDB cache). | `200` `{ ok: true }` |

### Scoped Automation Tokens (iOS Shortcuts)

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/tokens` | Lists issued automation tokens (hashes only—raw token is never retrievable after creation). | `200` `{ "tokens": AutomationTokenItem[] }` |
| `POST` | `/api/tokens` | Issues a new revocable SHA-256-hashed scoped bearer token. | Body: `{ label, scopes: ["shortcuts:ask"] }` → `201` `{ token, record }` |
| `DELETE` | `/api/tokens/:id` | Permanently revokes an automation token. | `200` `{ ok: true, revoked }` |

### Context Profiles

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/profiles` | Lists local `user_default` and `project` profiles stored in `data/ai-collab.db`. | `200` `{ "profiles": ProfileRecord[] }` |
| `POST` | `/api/profiles` | Creates a profile (`user_default` max 2k chars, `project` max 4k chars). | Body: `{ name, kind, contentMd }` → `201` `{ profile }` |
| `PATCH` | `/api/profiles/:id` | Updates profile name and/or Markdown content. | Body: `{ name?, contentMd?, basedOn? }` → `200` `{ profile }`. `basedOn` is the `updatedAt` of the version that was changed; `409` when another device was faster |
| `DELETE` | `/api/profiles/:id` | Deletes a profile (detaches from any threads via `ON DELETE SET NULL`). | `200` `{ ok: true }` |

### What Is Remembered

Short sentences of the owner that agents get in every conversation (`src/shared/memory.ts`). Every signed-in device and the terminal on the Mac can use these routes, the key of a shortcut cannot. After `memory.updated` in the event stream, load `GET /api/memory` again.

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/memory` | Every line, oldest first, the suggestions that wait, whether the app may suggest something, and how many sentences the owner said no to. | `200` `MemoryView`: `{ lines: MemoryLine[], waiting: MemorySuggestion[], suggests, refused }` |
| `PUT` | `/api/memory/lines/:id` | Adds or changes a line. The client chooses the id (8 to 64 letters, digits, and hyphens), so a repeated request adds nothing. `agent` is the one that it is for, or `null` for all. `basedOn` is the `updatedAt` of the version that was changed, or `null` for a new line. `from` is the message of the owner that it was taken from. `was` undoes a delete: the line comes back with its day and where it came from. The secret guard looks at the text, and characters that cannot be seen are taken out. | Body: `{ text, agent, basedOn, from?: { threadId, messageId }, was?: { cameFrom, createdAt } }` → `200` `{ line, offer? }`; `offer: true` once, after the first line that the owner wrote, when the app may offer to suggest such things. `409` when it was changed meanwhile, with the newest one as `line` in the envelope; `404` when it was deleted meanwhile; `422` for an empty line, more than 200 characters, a line that is there already, more than 3,000 characters for one agent, `SECRET_DETECTED`, or `AI_NOT_LINKED` |
| `DELETE` | `/api/memory/lines/:id` | Deletes a line. | `200` `{ removed: MemoryLine \| null }`: what stood there, for Undo |
| `DELETE` | `/api/memory` | Forgets every line and every suggestion that waits. What the owner said no to and the switch stay. | `200` `MemoryView` |
| `POST` | `/api/memory/suggestions/:id` | The owner's answer to a suggestion. `yes` makes a line of it, with other words or for another agent if they are given, and with the same checks as a new line. `no` keeps only a digest. `back` takes either answer back, for an hour. When two devices answer, the first one counts, and both get the same answer. | Body: `{ act: "yes", text?, agent? }`, `{ act: "no" }` or `{ act: "back" }` → `200` `{ state: "waiting" \| "yes" \| "no", line?, stopped? }`; `stopped: true` when this was the third no in a row and the app suggests nothing more. `404` when it is gone, `409` for `back` after an hour, `422` as above |
| `PUT` | `/api/memory/suggests` | Whether the app may suggest things to remember. | Body: `{ on }` → `200` `MemoryView` |
| `DELETE` | `/api/memory/refusals` | Forgets what the owner said no to, so that it can be suggested again. | `200` `MemoryView` |
| `GET` | `/api/memory/goes-along` | The texts that one agent gets with the next question besides the question, the newest messages, and the rules of the app, word for word as they stand in its prompt. `?agent=`, and `?threadId=` for a conversation; without it, for a new one. In a conversation with its workspace on, the first of them is what the agent is told about that, and `staysOut` says that what the app knows about the owner is not there, because it was not let in. | `200` `{ parts: [{ title, text }], leftOut, staysOut? }`; `leftOut` is how many lines have no room in a linked AI. `404` for an unknown conversation |
| `GET` | `/api/memory/file` | All lines as a Markdown file. `?timeZone=Europe/Berlin` sets the clock for the days in it. | `200` `text/markdown; charset=utf-8` with `Content-Disposition: attachment; filename="What your AIs remember.md"` |

### Threads, Room Brief & Export

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/threads` | Lists threads with unread/running/decision triage badges. Query: `?filter=active\|unread\|archived` and optional `?includeArchived=1`. `changedFiles` is the number of files that wait for the owner. | `200` `{ "threads": ThreadSummary[] }` |
| `POST` | `/api/threads` | Creates a new thread with default agents, mode, quality, council/relay configs, and optional profile. | Body: `{ title?, defaultAgents?, defaultMode?, defaultQuality?, councilConfig?, relayConfig?, briefMd?, profileId?, useUserProfile?, workspaceId?, webAccess?, changeFiles?, planCheck?, team?, role?, keepSkill?, connections?, machine? }` → `201` `{ thread, library? }`, or `400` if the profile or project folder does not exist. `changeFiles: true` needs a `workspaceId` (`400`) whose folder is open for changes (`409 CHANGES_CLOSED`). `team` is a copy of a saved team with its `id`, or `null`. `connections` are ids of connections that this device was allowed to switch on in the next conversation, with `POST /api/connections/use`; otherwise `403` with `switch_on_again`. `machine: { knowsYou?, project? }` switches the workspace on, not together with a folder or connections (`409` with `machine_not_together`), and `project` puts a copy of one in after a yes, see [Workspaces](#workspaces) (`403` with `switch_on_again` without it) |
| `GET` | `/api/threads/:id` | Returns full thread hydration snapshot (`thread`, `runs`, `rounds`, `messages`, `workItems`, `attachments`, `teamQuestions`, `changeSets`, `waiting`, `planWaiting`, `library`, `workflows`, `task`, `latestSeq`), always complete. In a conversation that has had a workspace there are also `machine` (`MachineNews`) and `givenFiles`. Each run includes `planJson`, `artifactMd`, and `configSnapshot.routing` (`RouteDecision`) when present. `stages` says which linked AIs are loading their model or reading the question right now (`{ [messageId]: "loading" \| "reading" }`), and `configSnapshot.linked` of a run where each of them answered, with which model, and what had no room (`missed`). See Section 2.1. | `200` `ThreadDetailResponse` |
| `PATCH` | `/api/threads/:id` | Updates thread title, defaults, profile binding, `workspaceId`, `webAccess`, `changeFiles`, `planCheck`, `team`, `pinned`, `archived`, or what is chosen from the library (`role`, `keepSkill`, `dropSkill`). | Body: partial thread settings → `200` `{ thread, library? }`, or `400` if the profile or project folder does not exist |
| `GET` | `/api/threads/:id/extras` | What the library added to a conversation, without its messages. Meant for after `workflow.updated` and `schedule.updated`. The thread snapshot has the same three fields; see Section 2.1. | `200` `{ library, workflows, task }`, or `404` |
| `DELETE` | `/api/threads/:id` | Stops the thread's active run and background work (retry, added agent, title, compaction), then deletes the thread and cascades runs, rounds, messages, attachments with their files, suggested changes, its workspace, and events. Waits at most 4 seconds for a provider that is slow to stop; its late output is discarded. Overlapping deletes share one result. | `200` `{ ok: true }`, or `404` if the thread does not exist |
| `POST` | `/api/threads/:id/read` | Advances `last_read_seq` for cross-device unread count & app badge sync. If both fields are omitted, marks through `latestSeq`. | Body: `{ lastReadSeq?: number, seq?: number }` → `200` `{ ok: true, thread }` |
| `PUT` | `/api/threads/:id/brief` | Replaces the thread's pinned Room Brief (`brief_md`, max 6,000 chars) and emits `brief.updated`. | Body: `{ briefMd: string }` → `200` `{ thread }` |
| `PATCH` | `/api/threads/:id/brief` | Alias of `PUT /api/threads/:id/brief`. | Body: `{ briefMd: string }` → `200` `{ thread }` |
| `GET` | `/api/threads/:id/export` | Exports the thread (brief, turns, critiques, syntheses, decisions) as a Markdown attachment. `?timeZone=Europe/Berlin` sets the clock for the times in it. The response body is raw Markdown, not JSON. The file is named after the conversation. | `200` `text/markdown; charset=utf-8` with `Content-Disposition: attachment; filename="…"; filename*=UTF-8''…` |
| `GET` | `/api/attachments/:id` | Returns a picture, or the text of a file, that was sent with a message. Ids are in `attachments` of the thread snapshot. | `200` with the picture's own `Content-Type` or `text/plain; charset=utf-8`, or `404` if it is gone |
| `GET` | `/api/threads/:id/events` | Thread-scoped SSE stream (see Section 3 below). | `200` `text/event-stream` |

### Search

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/search` | Finds conversations, archived ones included, that hold all the words of `?q=` in their title or messages. Words in quotes stay together. At most 30 conversations with 3 messages each; `?threadId=` looks into one conversation and lists up to 50. | `200` `SearchAnswer` (`src/shared/search.ts`): `{ terms, conversations: [{ threadId, title, archived, updatedAt, hits: SearchHit[], moreHits }], more }` |

### Saved Teams

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/teams` | The owner's teams, last used first. | `200` `{ teams: SavedTeam[] }` (`src/shared/saved-teams.ts`) |
| `PUT` | `/api/teams/:id` | Adds or changes a team. The client chooses the id (8 to 64 letters, digits, and hyphens), so a repeated request makes no second team. `basedOn` is the `updatedAt` of the version that was changed, and is left out for a new team. | Body: `{ team: TeamSettings, basedOn? }` → `200` `{ team }`; `400` for a team that cannot work, `404` when it was deleted meanwhile, `409` when it was changed meanwhile, `422` for a name that is taken or a 31st team |
| `DELETE` | `/api/teams/:id` | Deletes a team. Conversations that use it keep their copy. | `200` `{ ok: true }`, also when it was already gone |

### Library

Roles, skills, workflows, and scheduled tasks. `kind` is `role`, `skill`, `workflow`, or `schedule`.

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/library` | What the owner made or changed, last used first, then what comes with the app. Send the `version` you have as `If-None-Match` to get `304` while nothing has changed. | `200` `{ entries: LibraryEntry[], version }` (`src/shared/library.ts`) |
| `PUT` | `/api/library/:kind/:id` | Adds or changes something, or the owner's note for it. The client chooses the id of something new. `basedOn` is the `updatedAt` of the version that was changed, and is left out for something new or never changed. | Body: `{ item?, note?, basedOn? }` → `200` `{ entry }`; `404` when it was deleted meanwhile, `409` when it was changed meanwhile, `422` for a name that is taken, a text that is too long, or the 101st of a kind |
| `DELETE` | `/api/library/:kind/:id` | Puts something that comes with the app back to its original words and keeps the note, or deletes something of the owner. Conversations keep their copy. | `200` `{ entry, removed }`: the original or `null`, and what stood there, for Undo |

An error has `error.problem`, a code from `src/shared/library-words.ts`.

What stays on in a conversation is set in `POST /api/threads` and `PATCH /api/threads/:id`: `role` is an id or `null`, `keepSkill` and `dropSkill` are the id of a skill. The conversation keeps a copy of the text, so a later change in the library does not reach it. The answer then has `library`: `{ role, skills }`. At most 2 skills are on at once. `skills` in `POST /api/threads/:id/runs` and `POST /api/threads/:id/waiting` holds up to 2 ids that count for that message only.

### Workflows

One step of a workflow is one or more ordinary runs in the conversation. The Mac starts each part when the one before has ended, and goes on by itself after a restart.

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/threads/:id/workflows` | Sends a message to a workflow. The client chooses `id` (up to 128 characters); the same one again returns the same workflow. `agents` are the agents that the app showed before sending, in their order. An agent whose usual way is a paid API takes part only when it is among them. | Body: `{ id, workflowId, question, attachments?, agents }` → `202` `{ workflow: WorkflowView }` (`src/shared/workflows.ts`); `404` when the conversation or the workflow is gone, `409` while another workflow (`problem: "still_working"`) or run (`RUN_CONFLICT`) is at work there, `422 PROVIDER_UNAVAILABLE` with the `problem` `nobody_ready` or `too_few_agents` |
| `POST` | `/api/workflows/:id` | Stops a workflow, or does it again from one part on. `part` counts from 1, as in `steps[].part`; for one that is stuck, `agent` takes the place of the agent that could not go on. | Body: `{ do: "stop" }` or `{ do: "from", part, agent? }` → `200` `{ workflow }`; `404`, `409` while it is at work, `422` for a part that has not begun yet, or for a scheduled task, which starts again as a whole |

`WorkflowView.state` is `working`, `stuck` (it waits for the owner; `problem` says why and `nextAgent` who else could go on), `done`, `gaps` (a scheduled task that could not do all steps; it never waits for the owner), or `stopped`.

### Scheduled Tasks

The types are in `src/shared/schedules.ts`. The client chooses the id of a task (8 to 64 letters, digits, and hyphens).

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/schedules` | All tasks with their next time, their wishes, and up to 100 times that were, the newest first. `usedToday` counts the questions of the last 24 hours. `news` is what came, or did not come, since the owner looked. In a task that is on, `lacks` names the connections without which it cannot run the next time, each with its `name` and `why`. | `200` `{ tasks: ScheduleView[], usedToday, perDay, allPaused, news }` |
| `PUT` | `/api/schedules/:id` | Adds or changes a task, and switches it on (`on: true`) or off. `ceiling` is what the screen showed that each agent may use: `{ [agent]: { web, files } }`. Together with what is allowed now it is the most the task will ever get. It is needed to switch a task on that is new or uses something else than before. `from` is the id of the ready-made task, and `basedOn` the `updatedAt` of the version that was changed. For a task with `connections`, each agent in `ceiling` also has its `connections`, and the owner has to say yes: without a `proof` for exactly this the answer is `needs_yes`. `tryIt: true` asks for the same yes for a task that stays off and is only done once. | Body: `{ task: ScheduledTask, on, tryIt?, ceiling?, proof?, basedOn?, from? }` → `200` `{ task: ScheduleView }`; `403` with `needs_yes` and `needsYes: TaskYes` (what it `uses`, `web`, `folder`, and the `challenge` to sign, which is `null` on a device that cannot say yes); `404` when it was deleted meanwhile, `409` with `changed_elsewhere`, or before any yes with `too_many_tools`, `422` when a text is too long, there are too many tasks, the time is over, or something the task needs is not allowed or not there |
| `POST` | `/api/schedules/:id/now` | Does the task now, or as soon as it can. The client chooses `id` for the tap, so a repeated request changes nothing. `dueAt` names a time that was missed or failed, and `anyway: true` also uses what was to be left of the plans. | Body: `{ id, dueAt?, anyway? }` → `200` `{ task }`; `404` when the task or that time is gone, `409` with `still_working`, `422` when the task uses a connection and its yes has ended |
| `POST` | `/api/schedules/:id/wishes` | Adds or takes back one of the wishes that every next result follows, at most 10 with up to 200 characters. | Body: `{ add }` or `{ remove }` → `200` `{ task }`; `422` when it is too long or the 11th |
| `POST` | `/api/schedules/:id/seen` | The owner has seen the results so far. | `200` `{ ok: true }` |
| `DELETE` | `/api/schedules/:id` | Deletes a task and stops what it is doing. Its conversation stays, and the connections that the task used are switched off there. | `200` `{ ok: true }`, also when it was already gone |
| `POST` | `/api/schedules/pause` | Pauses all tasks at once. | `200`, as `GET /api/schedules` |
| `POST` | `/api/schedules/go-on` | Ends that pause. A task that was paused by itself stays paused. | `200`, as `GET /api/schedules` |

A task is `off`, `on`, or `paused`. Each time in its `history` is `waiting`, `running`, `ready`, `nothing_new`, `failed`, or `missed`. `why`, for the task and for each time, is a code from `src/shared/library-words.ts`; the sentences the owner reads are in the [troubleshooting guide](troubleshooting.md#15-the-library-and-scheduled-tasks).

### Connections

Services and programs that agents may use (`src/shared/connections.ts`). They are connected, and allowed more, only on the page that `npm run connections` opens on the Mac. These routes can take away without a proof. What gives an agent more needs an `OwnerProof`: a signature that the device makes with Face ID, Touch ID, or its code, over the `challenge` that came with what is on screen. It counts for this device, for exactly this act, once, and for 5 to 10 minutes.

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/connections` | All connections with their tools and rules (`off`, `ask`, or `free`), which agents can use connections, whether this device can say yes (`yesKey`), and where questions wait. With `?thread=<id>`, or `?thread=new` for the next conversation of this device, each one also has `isOnHere`, `alwaysHere`, and the `challenge` to switch it on there. No address and no key is in it. | `200` `ConnectionsOverview` |
| `PATCH` | `/api/connections/:id` | Lowers what a connection may do, everywhere and at once: `isOn` can only be `false`, and a tool only get a lower rule. | Body: `{ isOn?: false, withoutAgents?, tools?: { [name]: "off" \| "ask" } }` → `200` `{ connection }`; `403` with `needs_mac` for everything that would allow more |
| `POST` | `/api/connections/use` | Switches a connection on in a conversation, or with `thread: null` in the next one that this device begins within an hour. | Body: `{ thread, connection, proof }` → `200` `{ result: "taken" }`; `403` or `409` with another `result`, `409` with `too_many_tools` |
| `DELETE` | `/api/threads/:id/connections/:connection` | Switches it off there, at once and also for an answer that is being written. The id `new` stands for the next conversation. | `200` `{ ok: true }` |
| `GET` | `/api/threads/:id/tool-calls` | Every step in a connection in this conversation, the oldest first. While `state` is `waiting`, `question` has everything that would be sent, `because` why it is asked, and `challenges` what this device signs for a yes (`null` when it cannot). | `200` `{ calls: ToolCallView[] }` |
| `GET` | `/api/tool-calls/:id` | One step with what was sent and what came back. `result` is `null` when nothing came back, and after 90 days. | `200` `{ call: ToolCallDetail }` |
| `POST` | `/api/tool-calls/:id/answer` | Answers a question. "No" needs no proof, and `why` goes to the agent. | Body: `{ answer: "no", why? }` or `{ answer: "once" \| "always", digest, proof }` → `200` `{ result: "taken" }`; `409` with `already`, `over`, `other`, or `proof_old`, `403` with `proof_wrong` or `no_key` |
| `POST` | `/api/tool-calls/:id/looked` | The owner has looked what became of a change that is `unknown`. A scheduled task may make the same change again. Needs no proof. | `200` `{ ok: true }` |
| `POST` | `/api/yes-key` | Lets the device that asks say yes from now on. `code` are the six digits from the page on the Mac. Only for a paired device, and only at an `https://` address of this app or at `http://localhost:<port>`. | Body: `{ code, credentialId, spki, alg }` → `200` `{ ok: true }`; `403` for a wrong number, `409` for one that is over or for another address, `422` for a key that cannot be used |

The results of a proof: `taken` (it counts), `already` (somebody answered before), `over` (the question or the connection is gone), `other` (it changed meanwhile), `proof_old` (load again and ask once more), `proof_wrong`, and `no_key` (this device was not set up).

A step is `waiting`, `allowed`, `running`, `done`, `failed`, `refused`, `stopped`, or `unknown`: a change went out, and no answer came back. The app never repeats such a change by itself. `holdsTask` marks one because of which a scheduled task leaves out the same change.

### Workspaces

The computer of their own that the agents of a conversation can have (`src/shared/machines.ts`). In the code it is a machine. It is set up, given to another agent, and made bigger only on the Mac, with `npm run workspaces`. These routes can switch one on in a conversation, put a copy of a project in, look, stop, go back, and take away. An `id` is that of the machine, one for each conversation.

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/machines` | What is set up, every workspace with its conversation, state, and size, and which questions wait for one. `setup: null`: nothing is set up. | `200` `MachinesOverview` |
| `PATCH` | `/api/machines` | Takes away, for all conversations and at once. | Body: `{ isOn?: false, withoutAgents?: agent[] }` → `200` `MachinesOverview`; `403` with `machine_needs_mac` for everything that would allow more |
| `POST` | `/api/machines/check` | Tries again from the inside whether workspaces are closed off. Takes some seconds. | `200` `MachinesOverview` with the new `setup.wall`; `409` with `machine_in_use` while an answer uses one |
| `POST` | `/api/machines/stop` | Stops everything in all of them. Questions that wait for one end too. | `200` `MachinesOverview` |
| `GET` | `/api/machines/:id` | One workspace: its size, how much was sent from it, the last lines of what runs there, and its steps, the newest first. | `200` `{ machine: MachineDetail }`, or `404` |
| `POST` | `/api/machines/:id/stop` | Stops the answer that is at work there and switches it off. What lies in it stays. | `200` `MachinesOverview` |
| `POST` | `/api/machines/:id/fresh` | Deletes everything in it. The next question gets a new one. | `200` `MachinesOverview` |
| `POST` | `/api/machines/:id/back` | Makes it like it was before an answer, or undoes that. Two equal requests at the same time are one. | Body: `{ to: <message id>, again?: true }` or `{ undo: true }` → `200` `{ at, run? }`; with `again` the question is asked once more, and `run: null` says that it was not; `409` when it cannot be, and nothing has changed then |
| `POST` | `/api/machines/:id/wake` | Wakes it for a look at its files. | `200` `MachinesOverview`; `409` with `machine_in_use` while another one is in use |
| `DELETE` | `/api/machines/:id` | Deletes it and switches the workspace off in its conversation. | `200` `MachinesOverview` |
| `GET` | `/api/machines/:id/files` | A folder, or a text in parts: `?path=` and `?from=`, the number that `next` gave. | `200` `{ kind: "folder", entries, next }` or `{ kind: "text", … }`; `409` with `machine_asleep` |
| `GET` | `/api/machines/:id/file` | A file as it is, `?path=`. The browser never shows it by itself (`Content-Disposition: attachment`, `application/octet-stream`). | `200` with the bytes; `409` with `machine_asleep` |
| `PUT` | `/api/threads/:id/machine` | Switches the workspace on in a conversation, or changes `knowsYou`: whether what is known about the owner goes along. | Body: `{ knowsYou? }` → `200` `{ thread }`; `403` with `machine_needs_mac` when none is set up, `409` with `machine_not_together` when a folder or a connection was used there |
| `GET` | `/api/threads/:id/project/look` | What of a project folder would go into the workspace, and what stays out. Nothing is sent. `?project=`. | `200` `ProjectOffer`, with what the device signs for a yes in `challenges` (`null`: it cannot say yes); `409` while the workspace is off |
| `POST` | `/api/threads/:id/project` | The yes to a copy of this folder in this conversation. It goes in with the next question. | Body: `{ project, media, suggests, proof }`, with the signature as for a connection → `200` `{ result: "taken" }`; `403` or `409` with another `result` |
| `PATCH` | `/api/threads/:id/project` | What becomes of it: suggest changes, bring in what changed on the Mac, choose a part when there is too much, put it in again. | Body: `ChangeProject` → `200` `{ ok: true }`; `409` when there is none |
| `POST` | `/api/threads/:id/project/find` | Looks now for what has changed in the workspace. What is new comes with the suggested changes. | `200` `{ isNew }` |
| `DELETE` | `/api/threads/:id/project` | Takes it out, also under an answer that is being written, which ends with that. | `200` `{ ok: true }` |
| `GET`, `POST` | `/api/new-thread/project/look`, `/api/new-thread/project` | The same for a conversation that has not begun. The yes counts for an hour, for the next `POST /api/threads` of this device with `machine: { project: { project, media, suggests } }`. | As above |
| `DELETE` | `/api/threads/:id/machine` | Switches it off there, also for an answer that is being written. What lies in it stays. | `200` `{ thread }` |
| `POST` | `/api/threads/:id/machine/files` | A file for the next message, as raw bytes. Its name is in the header `X-File-Name`, encoded with `encodeURIComponent`. | `201` `{ file: GivenFile, notice? }`; `413` over 25 MB, `422 SECRET_DETECTED` for a file with a key or password |
| `DELETE` | `/api/threads/:id/machine/files/:file` | Takes a file back that was not sent yet. | `200` `{ ok: true }` |
| `POST` | `/api/runs/:id/without-machine` | **Answer without it:** the question of this run does not wait for the workspace any more. | `200` `{ ok }` |
| `GET` | `/api/messages/:id/steps` | What an answer did there: its steps, the finished files (`made`), and how much was sent meanwhile. `endedBy` says why the workspace ended before the answer, `back` how to go back to before it, `takenBackAt` that somebody did, and `project` what went in for it. | `200` `MachineAnswer`; `404` for an answer without a workspace |
| `GET` | `/api/made/:id` | The copy of a finished file on the Mac, sent like a file above. | `200` with the bytes, or `404` |

### Messages for Later

A conversation holds one message that waits. The Mac sends it when the answer that is being written has ended, or when the agents it waits for are back.

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/threads/:id/waiting` | The message that waits, or that could not be sent (`problem`). | `200` `{ waiting: WaitingMessage \| null }` (`src/shared/waiting.ts`) |
| `POST` | `/api/threads/:id/waiting` | Leaves a message. The client chooses `id`; the same one again changes nothing. The body has the fields of a new run, with `content` for the text. | Body: `{ id, waitsFor: 'answer' \| 'agents', agents?, content, mode?, routing?, selectedAgents?, quality?, councilConfig?, relayConfig?, attachments?, givenFiles?, skills? }` → `202` `{ waiting }`; `409` when another one waits or the conversation is archived |
| `DELETE` | `/api/threads/:id/waiting/:waitingId` | Takes the message back. | `200` `{ message }` with everything that was left; `409` when it does not wait any more or is being sent |

### Suggested File Changes

What agents suggest waits in a `ChangeSet` (`src/shared/changes.ts`). Every version of a file has a `digest`; looking at a file and applying it send that digest back, so nothing is written that the owner did not see. How it works is in the [architecture guide](architecture.md#suggested-file-changes).

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/threads/:id/changes` | All sets of a conversation, without the texts. The thread snapshot has them too. | `200` `{ changeSets: ChangeSet[] }` |
| `GET` | `/api/changes/:id/file` | The differences in one file, 400 rows at a time. Query: `?path=` and `?from=`, the `next` of the page before. | `200` `ChangeRows`: `{ digest, rows: DiffRow[], next }` |
| `POST` | `/api/changes/:id/file` | The owner has looked at this version of a file, and keeps it or leaves it out. | Body: `{ path, digest, keep }` → `200` `{ changeSet }`; `409 CHANGES_OUTDATED` for another version |
| `POST` | `/api/changes/:id/apply` | Writes exactly these versions into the project folder, all of them or none. | Body: `{ files: [{ path, digest }] }` → `200` `{ changeSets }`; `409` with `CHANGES_OUTDATED` and the `files` in the way, `CHANGES_CLOSED`, or `CHANGES_WAITING`; `409 RUN_CONFLICT` while agents work in the conversation |
| `POST` | `/api/changes/:id/undo` | Puts the files back as they were, for 90 days, unless one was changed since. | `200` `{ changeSets }`; the same `409` codes |
| `POST` | `/api/changes/:id/recover` | Tries again to put right what a stop of the Mac left half done (`note.what` is `stuck`). | `200` `{ changeSets }` |
| `DELETE` | `/api/changes/:id` | Throws the changes away. The folder stays as it is. | `200` `{ changeSets }` |

### Runs & Orchestration Controls

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/threads/:id/runs` | Starts an Auto, Parallel, Council, Relay, or Collaborate run. `routing` is `"auto"` \| `"manual"`. `mode` may be `"parallel"` \| `"council"` \| `"relay"` \| `"collaborate"`. Omitting `routing`, `mode`, and `selectedAgents` defaults to Auto. Supports the `Idempotency-Key` header or `idempotencyKey` in the body for safe mobile retries: the same key in the same thread returns the first run with `deduplicated: true`. Returns `409 RUN_CONFLICT` with `{ activeRunId }` if a run is already active. `shownCompanies` holds the ids of linked companies that the screen has named as those that cost money; without them Auto answers `409 AI_ASK_FIRST` where it would ask one. Takes up to 4 images. ChatGPT receives them through its CLI; the CLIs of Claude, Antigravity, and Grok cannot take images (`supportsImages: false`), so those need the API transport, except in a conversation with a workspace, where they lie as files. It also takes up to 3 text files with the `mimeType` `text/plain`, each up to 500 KB; the file name decides whether it is one. Agents get at most 48,000 bytes of them, and `shortened` in the snapshot says when that was less than the file. Of a PDF the app sends the text, under the name of the PDF. The saved team of the conversation applies unless the run is Auto. See Section 2.1. | Header: `Idempotency-Key: <uuid>`<br>Body: `{ content?, prompt?, selectedAgents?, mode?, routing?: "auto" \| "manual", quality?, councilConfig?, relayConfig?, attachments?, givenFiles?, parentTurnId?, forkedFromRunId?, idempotencyKey? }` → `202` `{ run, promptMessage, userMessage, deduplicated, notices }` |
| `POST` | `/api/runs/:id/stop` | Stops an active run, or with `agentId` only what that agent writes. An agent can write several parts at once: `messageId` says which one, otherwise the one it started last is stopped. | Body: `{ agentId?, messageId?, reason? }` → `200` `{ ok: true, run }` or `{ ok: true, cancelled, messageId? }` |
| `POST` | `/api/runs/:id/interject` | **Steer Gate:** Queues a steering note during a Council, Collaborate, or Relay run without killing drafts. Late steers automatically promote (`synthesis` / `next_round`, Collaborate `specialists` / `review` / `converge`, or Relay `next_step`). `appliedTo` is the next planned phase; later phases of the run see the note as well, and so does a Collaborate revision or re-run subtask that comes first. A note for a paused last Relay step that is then skipped goes to the next turn. | Body: `{ content: string, mode?: "steer" \| "interrupt" }` → `202` `{ ok: true, appliedTo: "r2" \| "synthesis" \| "next_round" \| "interrupt" \| "specialists" \| "review" \| "converge" \| "next_step", message }` |
| `POST` | `/api/runs/:id/proceed` | **Go on with 2:** Advances Council R1 to R2 early once `>=2` drafts are complete, aborting stragglers. | `200` `{ ok: true, completedAgents, skippedAgents }` |
| `POST` | `/api/runs/:id/round` | Appends one more round (additional critique/rebuttal + fresh synthesis) to a completed Council run. The round works from the original answers, all earlier critiques, and the previous synthesis. | Body: `{ steerPrompt? }` → `202` `{ ok: true, run }` |
| `POST` | `/api/runs/:id/synthesize` | Triggers or retries Moderator Synthesis on preserved R1+R2 drafts (optional explicit `moderator`). | Body: `{ moderator? }` → `202` `{ ok: true, run }` |
| `POST` | `/api/runs/:id/promote` | **`Work It Out →`:** Promotes a completed Parallel run's existing answers directly into Council R2 + Synthesis (zero wasted R1). | Body: `{ councilConfig? }` → `202` `{ ok: true, run }` |
| `POST` | `/api/runs/:id/escalate` | Escalates a completed **single-model** run into a new Collaborate run. No JSON fields are read, but the `Content-Type: application/json` header is needed. See Section 2.2 for the exact preconditions, response, and status codes. | `202` `{ ok: true, run }` |
| `POST` | `/api/runs/:id/plan` | Answers a team plan that is waiting. Edits must fit the plan and its participants. `answers` and `note` reach every agent as the words of the user. | Body: `{ action: 'approve' \| 'solo', owners?: { [subtaskId]: agent }, remove?: subtaskId[], answers?: { [questionId]: text }, note? }` → `200` `{ ok: true, run }`; `400` for an edit that does not fit, `404` for an unknown run, `409` when no plan is waiting any more |
| `POST` | `/api/runs/:id/plan/hold` | Takes the time limit off a plan that is waiting, because the owner is changing it. `team.plan.waiting` is sent again with `deadlineMs: null`. | `200` `{ ok: true }`, `409` when no plan is waiting any more |
| `POST` | `/api/runs/:id/again` | **Try again:** asks the question of a run once more, with the same agents, team, files, and access. A Relay that has finished steps goes on after the last one. With `agentId` only that agent is asked, which also works for a run that was completed. `withoutProject: true`: this time the project does not go into the workspace. | Body: `{ agentId?, withoutProject? }` → `202` `{ run }`; `409` when the run was neither stopped nor failed, or the question or its files are gone, and `409 RUN_CONFLICT` while another run is active |
| `POST` | `/api/runs/:id/work-items/:itemId/assign` | Gives a `pending` or `running` part of a live team run to another agent. A running turn is stopped, and the new agent gets its text as a draft. The part does not count as failed. Asking for the present owner changes nothing. | Body: `{ owner: agent }` → `202` `{ ok: true, workItem }`; `404` for an unknown part, `409` when the part is finished, the run is over, the plan still waits, or the agent is not available, `402` when a spend limit is reached |
| `POST` | `/api/runs/:id/add-agent` | **`+ Ask <agent>`:** Runs only the specified unselected agent on an existing turn and appends its card. | Body: `{ agentId }` → `202` `{ ok: true, message }` |
| `POST` | `/api/runs/:id/relay-resume` | Resumes a Relay run in `paused_on_error` state by retrying or skipping step *k*. | Body: `{ action: "retry" \| "skip" }` → `202` `{ ok: true, run }` |
| `GET` | `/api/runs/:id/trace` | Returns the metadata-only JSONL trace spans for a run (`data/traces/<runId>.jsonl`). | `200` `{ runId, spans: TraceSpan[] }` |

### 2.1 Auto routing, `collaborate`, and thread/run snapshots

`POST /api/threads/:id/runs` routing policy (`resolveRoutingPolicy`):

1. If the body includes `routing: "auto"` or `routing: "manual"`, that value wins.
2. Else if `mode` is present **or** `selectedAgents` is a non-empty array, the policy is `"manual"`.
3. Else the policy is `"auto"`.

On the Auto path the engine ignores a client-supplied mode for execution and uses `RouteDecision.resolvedMode`. Manual Collaborate is requested with `{ "routing": "manual", "mode": "collaborate", "selectedAgents": ["claude", "grok", "antigravity"] }` (any healthy subset). A single remaining agent always resolves to `mode: "parallel"`.

Successful `202` body:

```json
{
  "run": { "id": "run_…", "mode": "collaborate", "selectedAgents": ["claude", "grok"], "planJson": null, "artifactMd": null, "configSnapshot": { "routing": { "policy": "auto", "outcome": "team", "agents": ["claude", "grok"], "resolvedMode": "collaborate", "quality": "fast", "taskClass": "coding", "confidence": 0.84, "source": "heuristic", "reason": "Multi-part build task" } } },
  "promptMessage": { "id": "msg_…", "kind": "prompt" },
  "userMessage": { "id": "msg_…", "kind": "prompt" },
  "deduplicated": false,
  "notices": []
}
```

`GET /api/threads/:id` snapshot fields added for Auto / Collaborate:

**`RunRecord` (Collaborate / Auto):**
- `mode`: `"parallel"` \| `"council"` \| `"relay"` \| `"collaborate"`
- `planJson`: `string | null` — serialized `TeamPlan` after the plan phase
- `artifactMd`: `string | null` — shared Markdown artifact, later replaced by the converged deliverable
- `configSnapshot.routing`: `RouteDecision`
- `configSnapshot.escalateFromRunId` / `priorAnswerContext`: present on runs started by escalate
- `forkedFromRunId`: source run id when escalated
- `configSnapshot.team`: the saved team the question was asked with, as it was then
- `configSnapshot.remember`: `{ agent, promptHash }`, the agent that may point at something to remember in this run; missing when nobody was asked to. What is remembered itself is never in a run
- `configSnapshot.extras`: what the library added, `RunExtras` in `src/shared/run-extras.ts`; missing for a run without it. `texts` names the role and the skills of that run; their words stay on the Mac, so `text` is empty here. A part of a workflow or of a scheduled task also has `partOf` (`{ workflow, part, of, title, task? }`), `ceiling` (the most each agent may use), and `neverPaid`; a scheduled task also has `unattended`
- Threads carry `webAccess`, `workspaceId` (a registered project folder), `changeFiles`, `planCheck` (`never` \| `deep` \| `always`), and `team`; all can be set on create and with `PATCH`
- `connections`: the ids of the connections that are on in the thread, missing when there are none. In the list of threads, `waitingCalls` is the number of steps that wait for a yes. A run keeps what was on, with the names of then, in `configSnapshot.access.connections`
- `machine`: `{ isOn, knowsYou }`, missing in a conversation that never had a workspace. A run that was asked with it has `configSnapshot.access.machine`, and `givenFiles` in its body are the ids of up to 10 files that came before with `POST /api/threads/:id/machine/files`. With them, `content` may be empty
- Messages carry `activity` (searches, files read, steps in connections, refusals) and `citations` (sources). A question that the owner typed has `typed: true`; one that came from a button, a shortcut, a workflow or a scheduled task does not

**Beside the records:**
- `planWaiting`: `{ runId, deadlineMs, participants }` while a team plan waits for an answer, otherwise `null`. `deadlineMs` is `null` when there is no time limit
- `changeSets`: suggested file changes, as from `GET /api/threads/:id/changes`
- `waiting`: the message for later, or `null`
- `attachments`: `{ id, messageId, filename, mimeType, sizeBytes, shortened? }[]`, the pictures and files of all messages; `GET /api/attachments/:id` returns one
- `teamQuestions`: `{ id, runId, from, to, question, answer, answerMessageId, createdAt }[]`, what teammates asked each other
- `library`: `{ role, skills }`, what is chosen for the next messages; `role` is `null` when there is none
- `workflows`: `WorkflowView[]`, every workflow of the conversation with its steps, `runIds`, and `resultRunId`
- `task`: the scheduled task whose results come here (`ScheduleView`), otherwise `null`

**`RouteDecision` (`configSnapshot.routing`, also on `run.routed`):**

| Field | Type | Meaning |
| :--- | :--- | :--- |
| `policy` | `"auto"` \| `"manual"` | Resolved routing policy. |
| `outcome` | `"single"` \| `"team"` | One agent vs. several. |
| `provider` | `ProviderId` (optional) | Set when `outcome` is `"single"`. |
| `agents` | `ProviderId[]` (1–4) | Healthy agents selected for the run. |
| `resolvedMode` | `"parallel"` \| `"council"` \| `"relay"` \| `"collaborate"` | Mode the engine actually runs. Single-agent outcomes always resolve to `"parallel"`. |
| `quality` | `"fast"` \| `"deep"` | Quality tier copied onto the run unless the client sent `quality`. |
| `taskClass` | `"coding"` \| `"reasoning"` \| `"research"` \| `"current_events"` \| `"creative"` \| `"multimodal"` \| `"chat"` \| `"other"` | Heuristic / classifier task label. |
| `confidence` | `number` 0–1 | Router confidence. |
| `source` | `"mention"` \| `"single_healthy"` \| `"heuristic"` \| `"llm"` \| `"heuristic_fallback"` \| `"manual"` | How the decision was produced. |
| `reason` | `string` (1–240) | Short human-readable explanation. |
| `teamPlan` | `{ id, title, owner, role }[]` (optional, max 8) | Optional lightweight team sketch. |
| `leftOut` | `{ agent, why, untilMs?, standIns? }[]` (optional) | Agents that were asked for but are not ready. `why` is `limit`, `login`, `rest`, `missing`, `broken`, `pictures`, or `paid` (it only works through a paid API, and this run may not use one). `standIns` do their steps in the Relay of a saved team. |
| `insteadOf` | `{ agent, why, untilMs? }` (optional) | The agent Auto chose first, when another one answers in its place. |

**`WorkItemRecord` (`workItems[]` on the thread snapshot):**

| Field | Type | Meaning |
| :--- | :--- | :--- |
| `id` | `string` | Work-item id. |
| `runId` | `string` | Owning Collaborate run. |
| `subtaskId` | `string` | Plan subtask id (`s1`, …). |
| `title` | `string` | Subtask title. |
| `owner` | `ProviderId` | Current specialist; updated on reassignment. |
| `role` | `string` | Specialist role label. |
| `instructions` | `string` | Subtask instructions. |
| `status` | `"pending"` \| `"running"` \| `"completed"` \| `"failed"` \| `"reassigned"` \| `"skipped"` | Lifecycle. |
| `messageId` | `string \| null` | Assistant message streaming this subtask. |
| `createdAt` / `updatedAt` | `number` | Epoch ms. |

`TeamPlan` stored in `planJson`: `{ goal, execution: "solo" \| "team", soloAgent?, needsRevisionRound, successCriteria[], subtasks[{ id, title, owner, role, instructions, dependsOn[] }], questions?[{ id, question, assumption }], sharedArtifactOutline[] }`. A plan has at most as many parts as the team has agents, but three are always allowed. `questions` (up to 3) are for the user; the ones that were answered are taken out, so what stays is what the team settles by its `assumption`. `dependsOn` holds only the links the run honours: unknown ids, self-references, and the link that closes a cycle are removed. A work item stays `pending` while its inputs are unfinished.

### 2.2 `POST /api/runs/:id/escalate`

Promotes a finished single-model answer into a **new** Collaborate run on the same thread. The original run is left unchanged. The new run uses `routing: "manual"`, `mode: "collaborate"`, every currently healthy provider as `selectedAgents`, the source run's `quality`, `forkedFromRunId` = source id, and `configSnapshot.escalateFromRunId` plus `priorAnswerContext` carrying the last completed assistant reply.

**Request**
```http
POST /api/runs/:id/escalate
Content-Type: application/json
```
No JSON fields are read. An empty body or `{}` is accepted, but without the header the answer is `415`.

**Success `202`**
```json
{ "ok": true, "run": { "id": "run_…", "mode": "collaborate", "status": "running", "forkedFromRunId": "run_source", "selectedAgents": ["antigravity", "claude", "grok"] } }
```

**Preconditions & status codes**

| HTTP | Code | When |
| :--- | :--- | :--- |
| `404` | `NOT_FOUND` | `:id` is not a known run. |
| `409` | `VALIDATION_ERROR` | Source status is not `completed` or `completed_degraded` (`Only completed runs can be escalated to a collaborative team.`). |
| `400` | `VALIDATION_ERROR` | **Single-model precondition failed:** `selectedAgents.length !== 1` (`Escalate is available for completed single-model answers.`). |
| `409` | `RUN_CONFLICT` | The thread already has an active run (`queued`, `running`, `waiting_steer`, or `paused_on_error`). Envelope includes `activeRunId`. |
| `422` | `PROVIDER_UNAVAILABLE` | Fewer than two providers are currently routable (`A team needs at least two agents that are ready.`). |
| `202` | — | New Collaborate run accepted. |

### Messages & Decision Chips

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/messages/:id/retry` | Retries a failed/aborted agent card; accepts `{ transportOverride: "api" }` for one-tap **`Retry via API ($)`**. Runs the CLI even while its circuit is `open_auth`. | Body: `{ transportOverride?, forceApiFallback? }` → `202` `{ ok: true, message }` |
| `POST` | `/api/messages/:id/cancel` | Cancels a single streaming agent card. | `200` `{ ok: true, cancelled }` |
| `POST` | `/api/messages/:id/star` | Stars/unstars a Parallel reply (starred replies are prioritized in Tier 2 context carryover). | Body: `{ starred: boolean }` → `200` `{ ok: true, message }` |
| `PATCH` | `/api/messages/:id/star` | Alias of `POST /api/messages/:id/star`. | Body: `{ starred: boolean }` → `200` `{ ok: true, message }` |
| `POST` | `/api/decisions/:msgId/resolve` | Resolves a synthesis `<decision_card>` chip, broadcasts `decision.resolved` over SSE, and triggers its follow-up action (`followup`, `another_round`, or `apply_brief`). The choice is recorded only when the action could be carried out, and only once per card. With `apply_brief`, `previousBriefMd` holds the brief from before, for an undo. | Body: `{ optionId: string }` → `200` `{ ok: true, resolvedOptionId, action, message, decisionCard, run?, briefMd?, previousBriefMd? }`; `400` for an unknown option, `409` when it was already decided or another run is active, `422` when the text does not fit into the brief |

### Web Push Notifications

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/push/vapid-key` | Returns the VAPID public key for browser `PushManager.subscribe()`. | `200` `{ publicKey: string \| null, enabled: boolean }` |
| `POST` | `/api/push/subscribe` | Registers a validated `https://` push subscription (blocks private/loopback/link-local IPs). | Body: `{ subscription: PushSubscriptionJSON }` (or flat `{ endpoint, keys }` / `{ endpoint, p256dh, auth }`) → `201` `{ ok: true, id }` |
| `POST` | `/api/push/unsubscribe` | Removes a push subscription by endpoint URL. | Body: `{ endpoint: string }` → `200` `{ ok: true, deleted }` |
| `DELETE` | `/api/push/subscribe` | Alias of `POST /api/push/unsubscribe`. | Body: `{ endpoint: string }` → `200` `{ ok: true, deleted }` |
| `POST` | `/api/push/test` | Sends a lock-screen-safe test push notification to every device that has notifications on. | `200` `{ ok: true, sent, removed }` |

### iOS Shortcuts / Action Button Webhook

| Method | Path | Description | Key Request / Response |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/shortcuts/ask` | Fire-and-forget mobile capture returning right away (avoids iOS Shortcuts' ~30s timeout) while launching the run asynchronously and sending a Web Push notification on completion. Always creates a **new** thread. This body has **no** `routing` field: omitting both `mode` and `agents` starts `routing: "auto"`; sending either field starts `routing: "manual"`. `mode` may be `"parallel"` \| `"council"` \| `"relay"` \| `"collaborate"`. | Auth: Tailscale + `Authorization: Bearer <token>` (`shortcuts:ask`)<br>Body: `{ prompt, mode?: "parallel" \| "council" \| "relay" \| "collaborate", agents?: ProviderId[], quality?: "fast" \| "deep", title? }`<br>`202` `{ threadId, runId, url }` |

---

## 3. Thread-Scoped SSE Protocol

### Endpoint & Cursor Negotiation
```http
GET /api/threads/:id/events?afterSeq=<seq>
Accept: text/event-stream
Last-Event-ID: <seq>
```

- If the standard **`Last-Event-ID`** header is present and is a decimal integer, the server uses that value and **ignores** `?afterSeq=<n>`.
- Otherwise, if `?afterSeq=<n>` is a decimal integer, the server uses the query parameter.
- If neither is a valid integer, replay starts at `0`.
- **Subscribe-Before-Query (Zero-Gap / Zero-Duplicate):** `ThreadEventBus.subscribe()` registers the live subscriber queue *before* reading missed events from `run_events`, buffers live events arriving during replay, deduplicates by strictly monotonic `seq`, and then drains live events in order.
- **Retention Floor (`sync_required`):** Each thread tracks `min_retained_seq` in `thread_event_floor`. If a client reconnects with `afterSeq > 0 && afterSeq < min_retained_seq`, the server emits a `sync_required` event instructing the client to re-hydrate via `GET /api/threads/:id`. It does the same, with `reason: "events_unknown"`, when `afterSeq` is later than the newest event, as after an older backup was restored.
- **Heartbeats:** Every **15 seconds**, the server writes a keepalive comment and an empty `heartbeat` event, without an `id`, so mobile carrier NATs and Tailscale proxies do not silently drop idle SSE connections.
- **Disconnect ≠ Cancel:** Closing the browser tab, locking the phone, or dropping 5G unsubscribes the listener via `stream.onAbort()` **without** canceling the running orchestration. Explicit cancellation requires `POST /api/runs/:id/stop`.
- **Slow-Consumer Protection:** Each subscriber has a bounded in-memory queue (default `500` events). If a stalled mobile socket falls behind, that subscriber is evicted cleanly without blocking the orchestrator or other connected devices; upon reconnect it replays from SQLite.

### Frame Format
```text
id: 42
event: message.delta
data: {"seq":42,"threadId":"thr_...","runId":"run_...","type":"message.delta","payload":{"messageId":"msg_...","agentId":"claude","delta":"Hello"},"createdAt":1766659200000}

: heartbeat

event: heartbeat
data: {}

```

### Event Types (`ThreadSSEEvent['type']`)

| Event Type | Purpose |
| :--- | :--- |
| `run.started` | Run persisted and orchestration started. Payload includes `run`, `userMessage` / `promptMessage`, `routeDecision`, `attachments` when pictures or files were sent, and `givenFiles` when files for the workspace were. |
| `run.routed` | Emitted **before** `run.started`. Payload: `{ routeDecision: RouteDecision, run }`. |
| `team.plan` | Collaborate plan and `work_items` persisted. Payload: `{ plan: TeamPlan, workItems: WorkItemRecord[], lead: ProviderId, fallback: boolean }`. `fallback` is `true` when the plan trailer stayed unusable after normalisation and the server substituted `fallbackTeamPlan`. |
| `team.plan.waiting` | The plan waits for the owner, because the conversation asks for it or because the plan has questions (never with `planCheck: 'never'`). Payload: `{ plan, workItems, deadlineMs, participants }`. Sent again with `deadlineMs: null` once the time limit is off. |
| `team.plan.approved` | The wait is over. Payload: `{ plan, workItems, by: 'user' \| 'timeout', solo? }`. Removed parts have status `skipped`. |
| `message.activity` | A streaming agent used something, was refused, or found a source. Payload: `{ messageId, agentId, activity?, citation? }`. |
| `message.stage` | A linked AI loads its model or reads the question, or something had no room. Payload: `{ messageId, stage?: "loading" \| "reading", missed?: ("older" \| "files" \| "texts" \| "notes")[] }`. |
| `usage.updated` | A new plan usage reading arrived. Payload: `{ provider, windows }`. |
| `team.subtask.started` | A specialist subtask began. Payload: `{ workItemId, subtaskId, title, role, owner, agent, status, messageId, revision }` (`revision: true` during the optional revision round). |
| `team.subtask.done` | A specialist subtask finished. Payload: `{ workItemId, subtaskId, title, role, owner, agent, status, ok, messageId }`. |
| `team.subtask.reassigned` | A part changed hands. Payload: `{ workItemId, from, to, … }`. After a failure the server picks the new agent and also emits `run.degraded` with `reason: "specialist_reassigned"`. When the user chose the agent, the payload has `by: 'user'`, `status` (`reassigned` for a part that was being written, `pending` for one that had not started) and `stoppedMessageId`. |
| `team.question` | An agent asked a teammate something, or got its answer. Payload: `{ question }` as in `teamQuestions`. Sent once with `answer: null` and once more when it is answered. |
| `team.review` | Cross-review completed and `artifactMd` assembled. Payload: `{ artifactMd, reviews: TeamReview[] }` where `TeamReview` is `{ criticalGap, gaps[], patchedSections[{ section, patch }], confidence? }`. |
| `team.converged` | Lead produced the unified collaborative deliverable. Success payload: `{ messageId, artifactMd, verdict }`. If converge fails, payload is `{ artifactMd, degraded: true }` and the run finishes `completed_degraded`. |
| `run.notice` | Informational banner (e.g., secret-guard warning, fallback notice). |
| `run.degraded` | Run survived partial agent failure (e.g., Council `3→2` or Moderator fallback). |
| `round.started` | New round began (`direct`, `independent`, `critique`, `rebuttal`, `synthesis`, `relay_step`, `team_plan`, `subtask`, `team_answer`, `team_review`, `team_revision`, `team_converge`). |
| `round.completed` | Round finished; carries summary counts / verdict tallies. |
| `message.started` | Agent message card created (`agentId`, `transportMode`, `modelId`, `kind`). |
| `message.place` | An agent has to wait because too many are at work, or got its place. Payload: `{ messageId, agentId, queuedAt }` when the wait begins, `{ messageId, agentId, gotPlaceAt }` when it ends. Not sent for a step that starts at once. |
| `message.thinking` | Batched (~60ms) reasoning/thinking text delta. |
| `message.delta` | Batched (~60ms) Markdown response text delta. |
| `message.done` | Message finalized (`status`, `parsedVerdictJson`, latency, tokens, cost, or error details). |
| `steer.queued` | User steer accepted during an active round. |
| `steer.applied` | Queued steer injected into Round 2, Synthesis, Collaborate `specialists` / `review` / `revision` / `converge`, the next Relay step (`next_step`), next round, or applied as an interrupt. Published once per note, for the first phase that sees it, which can be earlier than the phase announced in the `202` response. |
| `decision.resolved` | Synthesis Decision Card option resolved (syncs chips across all devices). |
| `brief.updated` | Thread Room Brief (`brief_md`) updated. |
| `thread.updated` | Thread metadata changed (e.g., auto-title generated, pin/archive). `library` is present when the role or the skills of the conversation were set. |
| `changes.updated` | Suggested file changes were added, looked at, applied, undone, or thrown away. Payload: `{ files }`, the number of files that wait. Load the sets with `GET /api/threads/:id/changes`. |
| `memory.updated` | A sentence of this conversation was suggested, or the owner answered. The payload is empty; `GET /api/memory` has what waits. It does not make the conversation unread. |
| `tools.updated` | A step in a connection began, ended, or waits for the owner. Payload: `{ messageId, waiting }`, with the number of steps that wait in this conversation. Load them with `GET /api/threads/:id/tool-calls`. |
| `machine.updated` | The workspace of this conversation stands differently: awake, at work, asleep, gone back, with another state of the project in it, or somebody waits for it. Payload: `MachineNews`, always whole. When `wentBackAt` is another one than before, load the answers on screen again. |
| `machine_step.updated` | A step in the workspace began or ended. Payload: `{ step: MachineStep }`. |
| `waiting.updated` | The message for later was left, sent, taken back, or could not be sent. The payload is empty; `GET /api/threads/:id/waiting` has the message. |
| `workflow.updated` | A workflow began, got a step further, waits for the owner, or ended. Payload: `{ id, state }`. Load it with `GET /api/threads/:id/extras`. |
| `schedule.updated` | Something changed for the scheduled task of this conversation. The payload is empty; `GET /api/threads/:id/extras` has the task, and `GET /api/schedules` all of them. |
| `provider.status` | Provider quota reset timestamp changed, or its login expired or works again (`health`). For a linked AI the payload is `{ provider, linked: LinkedView }`, without `health`. |
| `run.paused` | Relay run paused at step `k > 1` (`paused_on_error`) awaiting Retry/Skip. |
| `run.completed` | Run reached terminal state (`completed`, `completed_degraded`, `aborted`, `failed`). `run` holds the run as it is stored, with its plan, lead and result. |
| `run.interrupted` | The server restarted while the run was going on and closed everything that was open. Load the conversation again. A run that had already ended and only repeated one step keeps its earlier state. |
| `sync_required` | Client's `Last-Event-ID` fell behind `min_retained_seq`, or is later than the newest event (`reason: "events_unknown"`); client should re-fetch `GET /api/threads/:id`. With `reason: "thread_deleted"` the conversation is gone. |

---

## 4. Error Envelope & `ERROR_CODES` Taxonomy

All API errors return a consistent JSON envelope (`src/shared/errors.ts`):

```json
{
  "error": {
    "code": "CLI_SUBSCRIPTION_CAP",
    "message": "Claude subscription rate limit reached.",
    "provider": "claude",
    "retryable": false,
    "actionHint": "Claude can answer again when its limit resets (Mon 4:15 PM). Until then, ask another agent.",
    "resetsAtMs": 1766679300000
  }
}
```

`problem` stands in errors of the library, workflows, and scheduled tasks: a code from `LIBRARY_CODES` in `src/shared/library-words.ts`, such as `gone`, `title_taken`, `too_long`, `changed_elsewhere`, `still_working`, `nobody_ready`, or `not_allowed`. `message` is then the sentence for the owner. `code` stays one of the codes below, most often `VALIDATION_ERROR` or `NOT_FOUND`. In errors about connections it is `needs_mac` (only the page on the Mac can allow this), `too_many_tools`, `switch_on_again`, or `needs_yes`. In errors about workspaces it is `machine_needs_mac`, `machine_not_together` (a folder or a connection was used in this conversation, or is chosen), `machine_in_use`, or `machine_asleep`.

`reason` stands only in `TAILSCALE_USER_DENIED`, when the address is right and the account is the problem: `account_not_allowed`, `no_account_allowed` (`TAILSCALE_ALLOWED_LOGINS` is empty), or `account_changed` (the device was paired with another account). No answer names an account that is allowed.

### Complete `ERROR_CODES` Table

| Code | Typical HTTP / Context | Retryable | Meaning & Recommended Action |
| :--- | :--- | :--- | :--- |
| `CLI_NOT_FOUND` | Adapter / `503` | No | CLI binary missing on `PATH`. Run `npm run doctor` on the Mac. |
| `CLI_AUTH_EXPIRED` | Adapter / `401` | No | Local CLI OAuth token expired; opens `open_auth` circuit. Re-login (`claude auth login` / `agy login` / `npm run grok:login` / `npm run codex:login`), then Retry. |
| `CLI_SUBSCRIPTION_CAP` | Adapter / `429` | No | Rolling subscription quota window hit; opens `open_quota` until `resetsAtMs` with **zero retries**. Wait or tap `Retry via API ($)`. |
| `CLI_TIMEOUT_WALL` | Adapter / `504` | Yes | The whole answer took longer than `WALL_TIMEOUT_MS` (default `900000`). Retry or ask for less at once. |
| `CLI_TIMEOUT_STALL` | Adapter / `504` | Yes | Nothing arrived for `STALL_TIMEOUT_MS` (default `120000`; three times that for ChatGPT and Antigravity). Retry or use `fast` tier. |
| `CLI_EXIT_NONZERO` | Adapter / `502` | Yes | Child CLI exited with non-zero status outside auth/quota patterns. |
| `CLI_PARSE_ERROR` | Adapter / `502` | Yes | The CLI's output could not be read, or it finished without any answer text. Retry; if it persists, update the CLI. |
| `CLI_MODEL_UNAVAILABLE` | Adapter / `502` | No | The CLI or the paid API does not know the configured model, or the account does not include it. The Grok and Codex CLIs first try once more with their default model. Correct `<PROVIDER>_MODEL_FAST` / `_DEEP`, or `<PROVIDER>_API_MODEL_FAST` / `_DEEP` for the paid API. |
| `MODEL_NO_ANSWER` | Adapter / `502` | Yes | The provider worked, but the model wrote no answer, or a Grok CLI answer was cut off, because it reached its output limit or declined. Retry or reword; on the API transport, raise `MAX_OUTPUT_TOKENS` if it ran out of room. |
| `ACCESS_LOWERED` | Run | Yes | The owner took away web search or the project folder while the agent was using it, or the folder could not be found for about ten seconds, so its answer was stopped. Retry asks again with what is still there. |
| `MACHINE_ENDED` | Run | Yes | The workspace of the conversation could not start, or ended before the answer did. The message says why, and `endedBy` in `GET /api/messages/:id/steps` has the reason as a word. It never moves to a paid API. |
| `SANDBOX_ERROR` | Adapter / `500` | No | Seatbelt `strict` mode failed (`sandbox-exec` unavailable/nested) or invalid sandbox directory. |
| `API_KEY_MISSING` | Adapter / `400` | No | API transport requested without the corresponding `*_API_KEY` in `.env`. |
| `API_AUTH_INVALID` | Adapter / `401` | No | Provider rejected API key (`401`/`403`); opens `open_auth` circuit. |
| `API_RATE_LIMITED` | Adapter / `429` | Yes | Transient API RPM/TPM throttle (`429`/`529`); honors `Retry-After` (max 1 jittered retry). |
| `API_QUOTA_EXCEEDED` | Adapter / `402`/`429` | No | Upstream API billing/credit quota exhausted; opens `open_quota`. |
| `API_UPSTREAM_ERROR` | Adapter / `502` | Yes | Upstream `5xx`, network transport error, or a response without any answer text or a stated reason. |
| `AI_AWAY` | Adapter | For companies | The computer or the company of a linked AI did not answer. |
| `AI_NOT_LINKED` | `422` / `409` | No | A linked AI that was named is removed, switched off, or linked on another Mac. Nobody was asked. |
| `AI_ASK_FIRST` | `409` | No | Auto would ask a company, and the request did not name it in `shownCompanies`. Nobody was asked. `companies` in the envelope lists their ids: show where the question goes, then send it again with them. |
| `CIRCUIT_OPEN` | Pre-flight / `503` | No | Provider circuit breaker is currently open (`open_quota`, `open_infra`, or `open_auth`). |
| `BUDGET_EXCEEDED` | Hook / `402` | No | `MAX_RUN_COST_USD`, `MAX_DAILY_COST_USD`, or `MAX_OUTPUT_TOKENS` safety cap exceeded. The two cost caps apply to paid APIs and to linked AIs of companies. |
| `SECRET_DETECTED` | Hook / `422` | No | The built-in `secret-guard` found a key or a password in a prompt, a file, a job, a profile, a line to remember or a brief (`SECRET_GUARD_MODE=block`), including the pre-router classifier scan. The message names the kind. |
| `RUN_ABORTED` | Run / `200` | No | Run or card was stopped by the user (`POST /api/runs/:id/stop`). |
| `RUN_CONFLICT` | `409` | No | Another run is already active in this thread (response includes `activeRunId`). |
| `PROVIDER_UNAVAILABLE` | `422` / `503` | No | Requested agent (e.g., via `@mention`) is disabled or unconfigured; Auto found zero healthy providers; mentioned agents are all unhealthy; or escalate found fewer than two healthy providers. |
| `CONTEXT_BUDGET_EXCEEDED` | Adapter / `400` | No | The question is too long for a linked AI, also without older messages. Nothing was sent, or its server refused it. For the four agents older context is summarised or cut instead. |
| `AUTH_UNPAIRED` | `401` | No | Missing, expired, or revoked `__Host-ai_collab_session` cookie (or invalid `X-AI-Collab-CLI-Token`). |
| `AUTH_PIN_LOCKED` | `429` | No | The pairing code had 5 failed attempts and no longer works: create a new one with `npm run auth:pair`. Or there were too many attempts in 5 minutes: wait. |
| `TAILSCALE_USER_DENIED` | `403` | No | `Tailscale-User-Login` is missing, multi-valued, or not in `TAILSCALE_ALLOWED_LOGINS`. |
| `TAILSCALE_FUNNEL_BLOCKED` | `403` | No | Request carried `Tailscale-Funnel-Request`; Funnel is permanently forbidden. |
| `FORBIDDEN_HOST` | `403` | No | `Host` header not in `ALLOWED_HOSTS` / loopback allowlist. |
| `CSRF_REJECTED` | `403` / `415` | No | Cross-site `Origin` or `Sec-Fetch-Site` on a mutating endpoint (`403`), or no `Content-Type: application/json` (`415`). |
| `CHANGES_OUTDATED` | `409` | No | A suggested change is not the version the owner looked at, or the set was already decided. `files` in the envelope names the files in the way, each with a reason (`FILE_REASONS`). Load the sets again. |
| `CHANGES_CLOSED` | `409` | No | The project folder is not open for changes, cannot be found or read, or has no room left. `actionHint` has the command for the Mac. |
| `CHANGES_WAITING` | `409` | No | Other changes to this folder have to be decided or put right first. |
| `VALIDATION_ERROR` | `400` / `409` / `413` / `422` | No | Request body, query parameter, or model ID failed Zod validation, or the body is too large (`413`). `409` means that the run, the decision, the workflow, the scheduled task, or what is remembered is no longer in the state the request needs, such as escalating a run that is not `completed` or `completed_degraded`. |
| `NOT_FOUND` | `404` | No | Thread, run, message, profile, team, change, picture, file, workflow, scheduled task, line to remember, or something from the library not found. |
| `INTERNAL_ERROR` | `500` | No | Unexpected server error (sanitized; stack traces are never returned to clients). |
