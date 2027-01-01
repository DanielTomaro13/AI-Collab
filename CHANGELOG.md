# Changelog

All notable changes to **AI-Collab** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

**When you update:** run `npm run db:backup`, `git checkout -- package-lock.json`, `git pull`, `npm run deploy:mac`, and `npm run doctor`; see [Update](README.md#update). The packages changed, `npm run deploy:mac` gets them, and Node.js must be 22.16 or newer. The first start upgrades the database, after making a copy of it. If your version has no search yet, it prepares that too: with 2,000 conversations that took about 12 seconds in a test, and the database grew from 47 MB to 131 MB. If your `.env` still has `MAX_OUTPUT_TOKENS=4096`, `WALL_TIMEOUT_MS=180000`, or `STALL_TIMEOUT_MS=60000`, change them to `32000`, `900000`, and `120000`.

**New on 31 December 2026: workspaces**
- **What it is:** a computer of their own for your agents, inside your Mac and closed off from it. There they run programs, try out what they made, and hand you finished files. You can give them files of any kind, also Word and Excel.
- **A project in it:** after your yes a copy of a project folder goes in. There they change it and run its tests, and you decide about every changed file. Your folder stays as it is until you apply something.
- **Go back:** makes a workspace like it was before an answer, and **Undo** takes that back.
- **Off until you set it up:** `npm run workspaces` on the Mac is the only way, and after that every conversation begins without one. Without a workspace nothing changes. On your Mac itself agents still never run a command.
- **What it needs:** a Mac with an Apple chip, macOS 14, and 10 GB of free space. It costs nothing.
- **New. Tried by us on Linux only.** No workspace was started on a real Mac yet, also not with a project in it or to go back, and no real AI has worked in one: the agents' programs were tried with stand-ins for their models. See [workspaces](README.md#workspaces) and [what each wall holds](SECURITY.md#workspaces).
- **The service** gets 30 seconds to stop instead of 20. `npm run deploy:mac` sets that.

**New as well: Your AIs, and what they remember**
- **What it is:** one place for everything about each AI, at the foot of your conversation list. And you can tell all of them, or one of them, something that holds in every conversation.
- **What moved there from Settings:** the tab **Access** with the limits of each agent and your project folders, whether each one is signed in with **I've logged in, try again**, **Subscription use**, the switches of your linked AIs, and the way to your connections. **About you and your projects** is behind **Your AIs** as well. Settings has a line that leads there.
- **The same as before:** every limit and every choice that you made. A phone can still raise what an agent may use, and folders are still added only on the Mac.
- **Off until you want it:** nothing is remembered and nothing is suggested after the update, and as long as that is so, the agents get exactly the same texts as before. See [Your AIs](README.md#your-ais).

**New on 30 December 2026: a library and scheduled tasks**
- **What you notice first:** a new conversation begins with three suggestions and **See all 22**. The four ways of asking that stood there are now behind **Other ways to ask**, and as before behind **Auto**. A button **Library** stands beside **New conversation**.
- **Off until you switch it on:** every scheduled task. Nothing runs by itself after the update.
- **The same as before:** what an agent may use, your teams, and every message for which you choose nothing from the library.
- **Good to know:** a scheduled task needs a Mac that is on and awake, and it pauses when the device that switched it on is signed out. Every device has to be connected again after 30 days. In the same browser its tasks then go on; those with a connection wait for a new yes. See [the library](README.md#the-library) and [scheduled tasks](README.md#scheduled-tasks).

**New as well: connections**
- **What it is:** your agents can look things up in services that you use, such as Notion, Linear, or GitHub, and change something there after you said yes. Skills and plugins from other projects can go into your library.
- **Nothing is connected** after the update, and your conversations work as before. The only thing you notice is a second tab, **Connections**, in the library. `npm run connections` on the Mac is the only way to connect something.
- **Good to know:** no service was tried with a real account yet. Figma, Vercel, and Canva do not let AI-Collab in, and Google and Slack want you to have a developer account. See [connections](README.md#connections).

**New as well: other AIs**
- **What it is:** besides Claude, Antigravity, Grok, and ChatGPT, you can link AIs of your own: a free model on your Mac with Ollama, LM Studio, or llama.cpp, one on another computer of yours, or one of a company with your own key, such as DeepSeek, Qwen, Hugging Face, or OpenRouter.
- **Nothing is linked** after the update, and without a linked AI nothing changes, apart from one quiet line at the end of **Your AIs**. `npm run ais` on the Mac is the only way to link one.
- **Good to know:** it was tried with a real Ollama and llama.cpp and small models on Linux, and with no company, because nobody had a key. See [other AIs](README.md#other-ais) and what [nobody has tried yet](docs/other-ais.md#what-nobody-has-tried-yet).

### Added

Workspaces
- **`npm run workspaces`** opens a page on the Mac: one button loads what is needed, starts a first one, and tries from the inside whether it is closed off. There you also choose who may use one and how big it is, and switch off or delete. `-- list`, `-- check`, `-- off`, and `-- delete` do the same in the Terminal.
- **In a conversation** you switch it on with the button beside **Auto**. One AI, Auto, or a Relay uses it. Each conversation has its own.
- **While they work** the answer shows who is there and on what. Below it stand the finished files under **Made for you**, with **Open** and **Save**, each step with its command and the end of what came out, and how much was sent to the internet.
- **Files of any kind** go in, up to ten per message with 25 MB each, also with a message for later. One with a password or a key is refused, as everywhere.
- **Let … try it** hands the same files to another agent. **Go on** continues after 60 minutes or a stop.
- **Your AIs → Workspaces** lists all of them, with their files, **Start fresh**, **Switch off**, and **Delete**. The page of each agent says how long it worked there, and has **Take away**.
- **Project in the workspace** puts a copy of a folder from your list in, after a yes with Face ID, Touch ID, or the code of the device. The question before it says how much goes in and what stays out. With **Suggest file changes** the changed text files come back onto a card, with the last test that the workspace reports. **Bring them in** takes along what you changed on the Mac since, and **Take it out** deletes the copy.
- **Go back** stands below the newest answer, and on the page of a workspace for up to 5 moments of the last 14 days. **Go back and try again** asks the question once more. What was sent out, finished files, and what you applied on your Mac stay.
- **Never together** with a connection, or with a folder that agents read on your Mac. What your AIs know about you stays out until you tap **Let it in**.
- **Nothing starts** while something can be reached from inside that has to stay closed, such as your home network, or while nobody could try that. It is tried again when the network, a VPN, or macOS has changed.
- **Limits:** one is awake at a time, 20 GB for each with its moments and 40 GB together, and with less than 5 GB of free space on the Mac it is stopped.
- When you delete a conversation, its workspace goes too. After you go back to a backup all of them are off, and what is in them is in no backup.
- `npm run doctor` has lines about them once they are set up, the saved text of a conversation has the files and the steps, and a notification says how many files are ready.

Your AIs
- **A list** says who is ready, who is at work and in which conversation, and how full each subscription is. Below are what they all know, your project folders, and how to add an AI. It has a page for each AI; a tap on a name above an answer opens it.
- **What it did:** the last 5 or 20 answers of one AI, with the time each one took. What ran while you were not there says **By itself**.
- **Remembered:** one short sentence each, for all AIs or only for one, up to 3,000 characters for each AI. Write it down, or take it from a message of yours with **Remember this**. You can change or delete each line, save all of them as a file, or forget everything.
- **Suggest things to remember** is off at first. When it is on, the app can ask after an answer whether to keep a sentence that you typed. It takes only your own words, never those of an AI, a web page or a file. What you said no to is not suggested again, and after three noes in a row it stops by itself. No extra question goes to an AI for that.
- **What goes along with the next question** shows word for word what one AI gets besides your question and the conversation.
- **Use what is known about me** replaces **Use the notes about me** in a conversation. Off means that nothing of what is remembered goes along either.
- `npm run db:restore` brings back what was remembered when the backup was made, and says how much of it you had deleted since. When you remove a linked AI, what was remembered only for it goes too, and the page says so before.
- `npm run doctor` looks whether Claude Code keeps notes of its own for the folder of the app.

Other AIs
- **`npm run ais`** opens a page on the Mac. It finds Ollama, LM Studio, and llama.cpp by itself when you press the button, and leads from there to the first question in four steps. There you also change and remove them. `-- list` shows what is linked, and `-- off <name>` or `-- off all` switches off.
- **Ask one** with `@` and its name, or choose it like the four. It can sit in teams, workflows, and saved teams; own computers can also do scheduled tasks.
- **The app says where each question goes:** "this Mac", "your computer", or the company with its address, and what an answer costs. It never puts another AI in the place of one that you chose.
- **By itself** the app takes a linked AI only when none of the four can answer, and only when you allowed it. Own computers come first.
- **Nothing is cut in silence.** You choose how much a model reads at once, in pages. What had no room is named below the answer.
- They cannot search the web, read a folder, or use connections. Where you allow it, they suggest file changes in the way ChatGPT does.
- **Money:** companies count towards `MAX_RUN_COST_USD` and `MAX_DAILY_COST_USD`, also with a high price when the real one is not known.
- **Keys** are in files on the Mac that only you can read, never on the phone, in a backup, or in a log.
- `npm run doctor` has a line for each, and does not miss the programs of the four when another AI can answer. `ai-collab ask -a study` asks one from the terminal.
- A Mac without any of the four works with linked AIs alone.
- The sandbox also closes the folders of Ollama, LM Studio, and Hugging Face to the agents' programs.

Connections
- **`npm run connections`** opens a page on the Mac: connect a service by signing in or with a key, connect a program from npm, bring over what Claude, Claude Code, Codex, and Cursor already use, and take over a skill or a plugin from a link. `-- list` shows what is connected, and `-- off <name>` or `-- off all` stops it.
- **For each tool:** Off, Asks first, or Runs without asking. At first every tool asks. A tool that the service changes is off until you have looked at it.
- **In a conversation** you switch a connection on with the button beside **Auto**. Every conversation begins without one.
- **Your phone says yes** with Face ID, Touch ID, or the code of the device, to exactly what stands on the card: **Allow once**, **Always in this conversation**, or **No**. A line below the answer shows each step, with what was sent and what came back.
- **A change is made once.** It is not repeated without asking you, also when the connection broke off in the middle and nobody knows whether it was done.
- **Agents never see a key,** and they reach no service themselves. Sign-ins and keys stay in files on the Mac that only you can read, and are not in a backup.
- **Programs** run in a sandbox of their own that is closed except for one folder, which they can only read, and the internet if you allow it. Steps of their installation never run.
- **Library → Connections** on the phone shows everything and can only take away.
- **A scheduled task** can use the tools that run without asking. Before you switch it on, the app says what it may look up and do, and you say yes to that. Everything else is left out, and the result says so. It can make the same change again each time it comes.
- `npm run doctor` has a line for each connection. `TOOL_YES_TIMEOUT_MS` says how long an agent waits for a yes (10 minutes).
- Needs Claude Code 2.1.120, Codex 0.180.0, Grok 1.0.116, or Antigravity 1.5.30, or newer. Paid APIs cannot use connections.

The library
- **22 ready-made things:** 8 roles, 5 skills, 3 workflows, and 6 scheduled tasks. Each shows an example of what you give and what you get, who does it, and what it needs.
- **A role** stays on in a conversation, **a skill** counts for your next message or stays on with **Keep it on**, and **a workflow** has several steps, each done by its own agent. What you chose stands above the message box, and a tap never sends anything.
- **Your own words:** add two lines to anything that comes with the app, change every word of it, or make your own. **Back to the original** undoes your changes. You can keep 100 of each kind.
- When something works better with web search or needs a project folder, the app says so and lets you switch it on. It switches nothing on by itself.
- A workflow is one block in the conversation, with its steps. It goes on when you close the app and after a restart. A step that fails can be tried again or given to another agent, and what is done stays.
- [What was measured](docs/library-results.md) says how often each one was better than a plain question, and what was left out because it was not. Only Claude models were tried.
- [How to write your own](docs/library.md), in the app or as a file. `npm run bench -- --suite library` plays the test cases with your own accounts.

Scheduled tasks
- **Your Mac asks a question by itself**, every day, on weekdays, on some days, once a month, or once. **Do this regularly…** in the menu of a message makes a task of a question you have asked already.
- Before you switch it on, **What will happen** says when it comes, how many questions a month it takes, and what it may do. **Try it once** shows a result at once.
- It may search the web and read one project folder when you allow that. It can use connections when you have said yes to that in advance. It never changes files and never uses a paid API. Lowering a limit under **Your AIs** also counts for tasks; raising one does not.
- All tasks together ask at most 30 questions in 24 hours, and an agent whose subscription is more than 85% used is left for you.
- When the Mac was asleep, a task runs once it is awake again, as long as that is not too late. You choose how late. What was missed says why, with **Do it now**.
- **Different next time…** keeps a wish for all later results.
- A task pauses when it failed three times in a row, when its last 10 results were not opened, when its conversation is archived or deleted, or when the device that switched it on is signed out. Settings says so before you sign a device out.
- A notification tells you that a result is ready, that a task did not run, or that it was paused. It never says what the task is about.

File changes
- **Agents can suggest changes to the files of a project folder.** They work on a copy. You look at each file, before and after, and nothing in your folder changes until you say yes. See [how to switch it on](README.md#let-agents-suggest-file-changes).
- Off at first in three places: for each folder (`npm run projects -- changes <name> on`, on the Mac only), for each agent under **Your AIs**, and for each conversation.
- In a team the plan says who changes which file. The others check the changes, and what they find stands with the file until it is solved. "Nothing found" stands with a file only when nothing in the review can be about it.
- **Apply** writes all chosen files or none. If the Mac stops in the middle, the app puts everything back at its next start.
- **Undo** puts the files back for 90 days, as long as nobody changed them after that. On the Mac, `npm run projects -- applied` lists what is in your folders, `-- undo <number>` puts it back, and `-- give-up <number>` ends changes that got stuck, without writing anything.
- ChatGPT cannot open files, so where changes are on the app sends it the files it needs as text.
- When files wait below the end of the screen, the button "↓ 4 files to look at" leads to them.
- Files with passwords or keys, hidden files, links, and folders that tools fill are never changed. Agents run no commands there.
- An answer that uses web search or a project folder stops within seconds when you take that away under **Your AIs** or remove the folder on the Mac. A team goes on with what is left. A folder that cannot be reached for a moment ends nothing.
- `npm run doctor` says which folders are open for changes. `npm run doctor -- --check-access` also asks each program for three small changes and counts how many the app could use.

Asking
- **Text files and PDFs in a message**, up to three, for every agent and without an API key. A PDF is read on your phone or Mac, and only its text is sent. Scanned pages can go along as pictures. Long files are shortened, and a tap on the file shows exactly what the agents got.
- **Try again** for a team, a Work It Out, or a Relay that was stopped, failed, or cut off by a restart. A Relay goes on after its last finished step.
- **A menu on each message you sent:** copy it, change it and ask again, or ask another agent.
- **A message for later:** "Send when this answer is done" or "Send when Claude is back", with the time. One can wait in each conversation. You see it on all your devices and can change or cancel it. If it cannot be sent, the app says why and keeps your text.
- **Another agent steps in** when Auto chose one that turns out to be at its limit, and the page says so. This never uses a paid API, and an agent you chose or named yourself is never replaced. When a team leaves the work to one agent and that one cannot finish, the others in the team are asked.

Finding
- **Search** finds words, parts of words, and "words between quotes" in titles, questions, and answers, in any language, and opens the conversation at that place.
- **Archive** puts a conversation away without deleting it. The search still finds it, and a new message brings it back.
- The conversations stand under Pinned, Today, Yesterday, Last 7 days, and Earlier.
- **Tap the title** of a conversation to rename, pin, save, archive, or delete it.

Who does what
- **A picture of every run** with more than one step: a line for each agent, a bar for each step, and how much each did by time, text, or steps. Tap a bar for its details and the full text.
- **The screen "Who does what"**, behind the button with the bars at the top: what goes on in every conversation, how much each agent did in this chat, today, in 7 or in 30 days, and how full each subscription is.
- The button shows how many agents work in this conversation, `+` or a dot when they work in another one, and `!` when another conversation waits for you.
- **Give to…** hands a part of a team to another agent while the team works. The text written so far goes along, and the part does not count as failed.
- **Stop** ends the work of one agent while the others go on.
- **Waiting is not work.** Only a few agents work at the same time. One that has to wait is shown as "Waiting for a free place", and its time starts when it begins.
- **Less, Normal, or More** work for each agent. Auto and team plans follow it and say so. Agents you pick yourself always take part.

Teams
- **Auto**, the default: one box that sends a prompt to the best agent, or starts a team when you ask for one or the task has several parts.
- **Work Together (Team):** a plan, parts, a check by the others, fixes, and one final answer.
- A plan can have a part for each of four agents. A notice says when somebody has no part.
- **The team can ask you** up to three questions with its plan. Without an answer it works with the assumptions it named.
- **Agents can ask each other** one question each. The answers come before the check, and only when somebody asked.
- **Check the team's plan first** (Never, Deep runs, or Always): give parts to other agents, leave parts out, add a note, let one agent answer, or stop. Without an answer the team starts after 5 minutes (`PLAN_APPROVAL_TIMEOUT_MS`). A notification says when a plan is ready.
- **Ask the whole team →** hands a single answer to the team.
- The team's work is shown with a short notice when the final answer fails, is stopped, or comes back empty.
- **Your own teams:** who takes part, how they work, and a job for each agent in your own words. One tap starts a team, on every device. The search, saved conversations, and "Who does what" name the team. A team you leave before it is saved can be put back.
- In a team's Relay, others of the team do the steps of an agent that is not ready, and the app says who does them.
- **Wait for me** on a plan stops the clock. It also stops as soon as you change or type something there. What you typed stays on the device, also when the team started without it.
- The plan says how many of the team's questions are still open.
- An answer says which agents are missing from it, and why.

Agents and what they may use
- **ChatGPT as an optional fourth agent**, through the official Codex CLI and your ChatGPT plan (`npm run codex:login`). It can look at pictures and, when allowed, search the web.
- **Web search and one project folder for reading**, chosen for each conversation next to the prompt, with limits for each agent under **Your AIs**. New conversations start with chat only.
- `npm run projects -- add <folder>` adds a folder that agents may read. This works on the Mac only. Files with passwords or keys stay closed.
- Answers show which files were read, what was searched, what was refused, and links to sources. Sources found by one agent reach the others and the final answer.
- **How full each subscription is** stands on the page of each agent under **Your AIs**, with bars and reset times. Auto and teams spare an agent whose plan is nearly used up, and say why.
- **Your AIs** shows whether Claude, Grok, and Antigravity (from version 1.5.28) are signed in, with the command to sign in, and says when the agents' programs run without the macOS sandbox.
- **I've logged in, try again**, under **Your AIs** and above the message box when no agent is ready.

Phone and desktop
- On a wide window several answers stand next to each other, and text keeps a comfortable width.
- Text follows the text size set on the phone or in the browser.
- **New text** leads to the end of an answer that is being written, and from there the page follows.
- **Retry** on the message that the Mac cannot be reached.
- **Back closes the open panel** and stays in the conversation.
- The message box says who cannot answer and until when, and offers an agent who can.
- Without the Mac, the list marks the conversations that are "Only on your Mac".
- A conversation that was deleted on another device says so. What you typed there goes into a new one.
- The pictures you sent stand above your question and open large on a tap.
- A decision shows what it will do before you choose it, and one that changed the Room Brief can be undone.
- Tabs can be moved through with the arrow keys, Home, and End.

On the Mac
- **A copy before every database upgrade**, in `data/backups/`. The newest three are kept. Without a copy the database is not changed.
- `npm run doctor` checks the sign-in of each agent, whether its program still knows the options AI-Collab uses, the models of paid APIs when a key is set, old time limits in `.env`, and that macOS accepts the sandbox.
- `npm run doctor -- --check-access` tests with a harmless file that each program keeps to its limits. It takes up to three short model calls per program.
- `npm run doctor` shows the right values for the three lines in `.env` that your phone needs, and says whether the service runs.
- Proxy and certificate settings such as `HTTPS_PROXY` and `NODE_EXTRA_CA_CERTS` reach the agents' programs.
- The models of the paid APIs can be set apart from those of the subscriptions: `CLAUDE_API_MODEL_FAST` and `_DEEP`, `ANTIGRAVITY_API_MODEL_FAST` and `_DEEP`, `GROK_API_MODEL_FAST` and `_DEEP`.
- `AI_COLLAB_GROK_HOME_DIR` and `AI_COLLAB_CODEX_HOME_DIR` for a Grok or ChatGPT sign-in outside the data folder. The benchmark can use an existing one.
- `npm run bench` compares agents, ways of working, and versions of the app, and writes a readable report. See the [guide](docs/benchmark.md) and the [first results](docs/benchmark-results.md).
- A [live benchmark run](docs/benchmark-live-results.md) on 30 December 2026 used the real Claude, Antigravity, and Grok programs. The [earlier stand-in results](docs/benchmark-results.md) stay on their own page.

For programs that use the API
- For linked AIs: `linked` in `/api/providers/health`, `/api/access`, `/api/usage`, and `/api/workload`; `PATCH /api/linked/:id`; the event `message.stage`; `stages` in a conversation; `shownCompanies` when asking; the error codes `AI_AWAY`, `AI_NOT_LINKED`, and `AI_ASK_FIRST`. Their ids begin with `own:`.
- The routes for connections: `/api/connections`, `/api/connections/use`, `/api/threads/:id/connections/:connection`, `/api/threads/:id/tool-calls`, `/api/tool-calls/:id`, and `/api/yes-key`; the event `tools.updated`; `connections` when a conversation is made; `needs_mac`, `too_many_tools`, `switch_on_again`, and `needs_yes` as `problem`; `proof` and `tryIt` when a scheduled task is saved, and `POST /api/tool-calls/:id/looked`.
- The routes for the library, workflows, and scheduled tasks: `/api/library`, `/api/threads/:id/extras`, `/api/threads/:id/workflows`, `/api/workflows/:id`, and `/api/schedules`; the events `workflow.updated` and `schedule.updated`; `skills` when asking, and `role`, `keepSkill`, and `dropSkill` for a conversation; `problem` in some errors, with a short code for what is wrong.
- `GET /api/workload`, `PUT /api/workload/share/:provider`, `POST /api/runs/:id/work-items/:itemId/assign`, `GET /api/usage`, and `GET /api/attachments/:id`; the routes for file changes, saved teams, messages for later, and the search; `POST /api/runs/:id/again` and `/plan/hold`; `accessEnded` in `/api/auth/status`; the error codes `MODEL_NO_ANSWER`, `CLI_MODEL_UNAVAILABLE`, `CHANGES_OUTDATED`, `CHANGES_CLOSED`, and `CHANGES_WAITING`. `deadlineMs` of a waiting plan can be `null`. See the [reference](docs/api-reference.md).

### Changed
- **Long answers get more time.** They end after 2 minutes without new text (before: 1) or 15 minutes in total (before: 3). Paid APIs may write up to 32,000 tokens (before: 4,096), so a long answer can cost more.
- The live card of a team shows what each agent does and for how long. Afterwards the answer comes first, followed by **How the team did it**.
- Your question stays on screen while the answer is written.
- **Every answer counts.** All answers to a question are passed on to the next one. A star marks the ones you prefer.
- **Notifications say what happened**, such as "Claude has answered", "The team has questions for you", or "Grok is at its limit until 9:52 PM". They reach a phone that was off for up to a day.
- A conversation is named after your first question as soon as you send it.
- When an agent cannot take part, a line under your question says who, why, and until when.
- A saved conversation reads like the screen, with names, your local time, the jobs of a team, and the sources. The file is named after the conversation. Saving moved from Settings to the menu behind the title, and so did renaming.
- Renaming, pinning, or archiving no longer moves a conversation to the top.
- A part you stopped is shown as "Stopped", not "Failed". An agent that gave its part away is "Free". An agent with more than one part shows which comes next.
- Each way of working has one name everywhere, also in the shortcuts of the app icon.
- **Work It Out** shows drafts, criticism, and the final answer in the order they are written, with the names of the agents.
- A team starts only when you ask the agents as a group or set a task with several distinct parts. Topic words, lists, length, and pasted text no longer start one. When Auto is not sure and gets no quick answer, one agent answers.
- Auto puts at most three agents on a team and sends pictures to an agent that can see them without a paid API.
- When the lead cannot write the plan or the final answer, another agent does it.
- When one agent wrote everything, the others check it.
- A note sent while agents work reaches every later step and counts more than the first request.
- Earlier answers, and text that agents pass to each other, are given in full as long as they fit in `CONTEXT_BUDGET_TOKENS`. Long conversations use more tokens than before; a lower value limits that.
- Agents know today's date and what they may use, and say what needs checking when they cannot look it up.
- Naming agents in a message keeps the way of working you chose.
- Pictures are made small enough for one message, with at most three per message.
- The prompt box grows with its text up to about 40% of the screen.
- Signing out takes a second tap.
- Claude cannot change your own Claude Code settings, hooks, commands, agents, skills, or `CLAUDE.md`.
- Grok does not load hooks, MCP servers, rules, and skills that were set up for other tools.
- Antigravity runs with limits from AI-Collab, and a script checks each tool it wants to use. Versions before 1.5.8 can chat but get no access; run `agy update`.
- An answer stops with an error when a program reports that it did something it was not allowed to do.
- The default Grok models are `grok-4.5` (Fast) and `grok-4.6` (Deep). If the installed version does not know a model, it answers with its own default, and its page under **Your AIs** names the setting to change.
- Cost estimates use the current prices of the Claude API.
- `ai-collab` works from any folder, prints one answer after the other, and keeps the agents of a conversation that goes on.
- `./scripts/setup.sh` always updates the packages. It and `npm run deploy:mac` no longer run the tests of the app; `--with-tests` does.
- `npm run deploy:mac` is the step for the first installation and for updates. It waits until the app answers, and says why when it could not start.
- **Going back to an older copy never allows more than now.** Web search, project files, and file changes that you forbade an agent since then stay forbidden, folders that you removed stay away, and those that you closed for changes stay closed. The command names each of them. Before, they came back as they were in the copy.
- Two copies that are kept within the same second no longer get the same name.
- `npm run db:restore` refuses a damaged copy, a database of another program, and a data folder that is in use.
- `npm run dev:mock` has its own data folder and port, and ignores the sign-ins and keys in `.env`.
- The files of the app and large answers are sent compressed, so the phone needs much less data for them.
- The main building blocks were updated: Hono 5, Marked 18, Vite 8, TypeScript 7, and web-push 4. The app looks and works as before.

### Fixed

Agents
- **The final answer of Work It Out starts with the finished work.** The drawing, text, code, or choice you asked for comes first and complete, and what the agents agreed and disagreed about follows in a few lines. Before, it could be only a review of the drafts. With long texts the draft it builds on reaches the writer uncut. **Copy** at the answer and **Share** hand over the work.
- **Antigravity may think longer.** Its program prints nothing while it thinks, so it is stopped only after 6 minutes of silence, as ChatGPT is. Before, it was stopped after 2 minutes and hard questions failed.
- **On headless Linux, Antigravity can use a login saved with `agy login --no-browser`.** When `~/.gemini/antigravity-cli/antigravity-oauth-token-unified` (or the older token file) exists, AI-Collab starts `agy` with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, so the doctor, the sign-in check and runs see the same login as an SSH shell. The token file is never read. macOS still uses the keychain. SSH variables stay out of the scrubbed environment.
- **Claude Fast no longer fails because the fallback model matched the main model.** The default `CLAUDE_FALLBACK_MODEL` is `haiku`, and the Claude adapter leaves `--fallback-model` off when it would be the same as the model of the turn.
- **On a Mac, Antigravity and Claude answer again, and project folders open.** The programs of all four agents now run on a Mac in the automatic tests whenever the code that starts them changes, without accounts.
- Antigravity is told which files a project folder holds, because it can open files but not list them.
- **Grok 2 can read, list, and search a project folder, and search the web when you allow it.** Before, every file in the folder stayed closed for this version, and it was offered no web search.
- Errors of Claude and Grok say what happened and what to do. A refused Claude sign-in ends at once instead of after minutes.
- After you sign in again, Retry or a message to that agent alone brings it back.
- A Claude service that is overloaded no longer pauses Claude.
- An answer without any text is an error with a Retry, not an empty answer. An answer of a paid API that was cut off says so.
- Stop and the time limits also stop helper programs that a CLI started.
- **Retry via API** works with current Claude models, and a wrong model name shows what the provider says.
- Answers from your subscriptions no longer count towards the cost limits. Paid use does, and includes the thinking of Gemini and Grok.
- The tokens and time of stopped and failed answers are counted.
- The tokens that Claude reads include the part that went through its cache. Before, the figure was far too low, so do not compare it with older benchmark results.
- The short question with which Auto chooses counts towards the daily cost limit when it goes through a paid API, and is not asked once the limit is reached.
- A relay with a picture does not start when its first agent cannot look at pictures. The app says so.
- When `AI_COLLAB_GROK_HOME_DIR` names your own Grok folder, your chats in it are left alone.

Conversations
- The first message, text, pictures, notes, and an unsaved brief are kept when sending or saving fails, and stay with their conversation.
- Text entered at the moment the Mac answers is no longer lost in Safari.
- A sent picture that cannot be loaded always says so and can be tried again. In Safari its place could stay empty.
- A message whose reply was lost is not answered twice.
- Retry sends the real text of that step with its pictures, can be stopped, and updates the run. The next answers remember it.
- "Ask Grok …" goes to Grok.
- Plans, checks, and verdicts are never shown as raw data, and small mistakes in them no longer make them useless.
- A conversation with more than 50 messages keeps its structure.
- A decision counts only when it could be carried out, and only once.
- A team does all parts of its plan, also when there are more parts than agents.
- A team asks every agent that is ready before it gives up.
- Retry on a final answer of Work It Out asks the same as the first time.
- Auto gives separate answers when the question asks for them, instead of starting a team.
- When the Mac's disk was full while agents wrote, Stop or a restart ends the answer for good. Its cards no longer say "Writing…" for ever.
- "Ask the whole team" asks the whole team, also when the question names one agent.
- The same text is added to the Room Brief only once.
- When one answer cannot be shown, the rest of the conversation stays on screen.
- Stop is there again on every open page when a finished run gets one more round.
- Notices about the first message of a new conversation, for example that a key was taken out, are shown.
- The list says at once that the open conversation waits for your answer to a plan.
- A conversation you have read is not marked as new because its title changed.
- An agent's limit is no longer forgotten when an older answer of it ends.
- Answers cut off by a restart count with their time in "How much each did".
- Pictures stay with their conversation and are deleted with it. Deleting a conversation stops its work first, and deleted ones no longer come back.
- Summaries of long conversations are made from the full text, and one that failed is not saved.
- In a follow-up to side-by-side answers, each agent knows which earlier answer is its own.
- Wide tables scroll instead of breaking words, checklists show what is done, and very long answers no longer freeze the page.
- An answer that is nested thousands of levels deep is shown as plain text instead of leaving the app empty.
- After a restart of AI-Collab, an open page no longer shows a cut-off answer as still being written. It shows what is there and offers Retry.
- A finished answer stays finished when AI-Collab restarts while one step is being repeated.
- A Work It Out or a single answer that was cut off counts as finished once you retried its final answer.
- The app waits longer when a very long conversation is deleted.
- Pictures and added files are there again after the data folder was moved, or a copy was restored on another Mac.
- A conversation you have not read stays marked as new, also after a week.
- An open page shows the right conversation after an older copy of the database was restored.
- Messages for later go on after the disk of the Mac was full for a while.

Phone and Mac
- The app opens with the saved conversations when the Mac does not answer, and a half-loaded update no longer replaces the version that works.
- A phone that was signed out shows the sign-in page, deletes its saved conversations, and gets no more notifications.
- Signing out without a connection counts: the app tells the Mac the next time it is open and reaches it.
- Safari: menus are as high as other controls, and the conversation list gives the focus back to its button.
- Going back twice quickly closes two pages, not a third one as well.
- Safari on the Mac itself stays signed in at the plain `http://127.0.0.1` address, as long as Tailscale sign-in names are not set.
- Safari: **Retry** gets through again after the Mac was asleep.
- Without the Mac and without saved conversations, the app says what is wrong and opens by itself once the Mac answers.
- The sign-in page says whether the device was removed or its 30 days were over.
- A device that was connected again gets notifications again.
- The secret guard lets the public address of a coin or contract pass.
- The server starts again after a power loss, also when its old process number is in use by another program.
- `npm run db:backup` finishes while an agent is writing.
- The app asks for Node.js 22.16 or newer. It never started on 22.13 to 22.15.
- A comment after a quoted value in `.env` is no longer part of the value.
- `./scripts/setup.sh` no longer creates a folder called `~`.
- `npm run deploy:mac` no longer stops after the three lines for the phone are filled in.
- `npm run doctor` no longer says that a private address is open to the internet, and no longer advises to switch it off.
- The service starts again after Homebrew has updated Node.js, once it was installed anew. Installing it over a running one no longer leaves it switched off.
- A phone whose Tailscale account is not allowed says so, instead of "Wrong address".
- `npm run auth:pair` no longer shows a QR code that no phone can open.
- The log of the app is no longer written a second time to a file without a limit.
- Two AI-Collab programs that start at the same moment can no longer both use the same data. Commands wait while the database is being upgraded, and say so.
- Copies of the database that were cut off are deleted.
- `npm run projects` finds folders with accents in their names.
- `ai-collab ask … | head` ends quietly.
- When the disk of the Mac is full, the app says so.
- The search is faster when a question has words of one or two letters.
- `ai-collab` shows answers in the terminal without control characters. An export into a file stays as it is.

### Security
- The check for keys knows many more kinds of keys, and passwords in addresses. It no longer stops harmless text that only looks like a key. The log leaves keys out too.
- Grok's own records of a conversation are deleted after each answer.
- Going back to an older copy of the database does not give removed devices and keys their access back.
- Files that a message names with an `@` follow the limits of the conversation for every agent.
- Only the app writes to a project folder, and only the versions of files that you looked at and applied. The copies that agents work on are closed for writing by their programs.
- Added files are checked for keys and passwords as a whole before they are stored or sent.
- More kinds of key and password files stay closed, also key files of Google, Firebase and AWS under their usual names.
- On a Mac, the agents' programs can no longer read shell histories, Docker and package sign-ins, browser profiles, cloud drives, or the Pictures, Movies, and Music folders. Each program can read only its own sign-in.

### Removed
- `STORE_PROMPT_SNAPSHOTS`, which never had an effect. You can delete the line from your `.env`.

## [0.1.0] - 2026-12-25

### Added
- Public repository governance (`LICENSE` MIT, `SECURITY.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, GitHub issue forms, PR template, and Dependabot configuration).
- Local pre-commit secret and privacy leak guardrails (`.githooks/pre-commit`) blocking forbidden secret/state files, credential prefixes, personal home paths, and non-placeholder Tailscale hostnames, with automatic `gitleaks` integration.
- GitHub Actions CI pipeline (`.github/workflows/ci.yml`) with pinned actions, minimal `contents: read` permissions, Node 25.x typecheck, Vitest suites, production build, Playwright mobile E2E tests, `npm audit`, `gitleaks`, and tracked-file hygiene verification.
- Project toolchain scaffolding (`package.json`, TypeScript web/server configs, Vite, Vitest, `.env.example`, `.gitignore`, `.nvmrc`).

### Security
- Documented local-hosting threat model: loopback-only default (`127.0.0.1:8787`), active `403` rejection of `Tailscale-Funnel-Request`, dual-layer Tailscale + `__Host-` session cookie auth, chat-only tool-less CLI defaults, macOS Seatbelt isolation, personal CLI auth/ToS boundary vs. multi-user API keys, and zero standalone-app pollution.

[Unreleased]: https://github.com/DanielTomaro13/AI-Collab/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/DanielTomaro13/AI-Collab/releases/tag/v0.1.0
