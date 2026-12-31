# AI-Collab: your AI subscriptions, working as one team

**Claude, Gemini (Antigravity), Grok, and ChatGPT plan, split, and check work together, on your own Mac and from your phone.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 22.16](https://img.shields.io/badge/node-%3E%3D22.16-339933.svg)](https://nodejs.org/)
[![CI](https://github.com/DanielTomaro13/AI-Collab/actions/workflows/ci.yml/badge.svg)](https://github.com/DanielTomaro13/AI-Collab/actions/workflows/ci.yml)
[![Runs on: macOS](https://img.shields.io/badge/runs%20on-macOS-black.svg)](#set-it-up-on-your-mac)
[![App: PWA](https://img.shields.io/badge/app-PWA-5a0fc8.svg)](docs/phone-tailscale-setup.md)

AI-Collab lets several AI assistants work on one question. It runs on your own Mac, uses the subscriptions you already have, and opens as an app on your phone and on your Mac.

You type a question. For a simple one, it picks one agent: **Claude**, **Antigravity** (Gemini), **Grok**, or **ChatGPT**. For a bigger task it puts a team together. One agent makes a plan and splits the work, each writes a part, they check each other's parts, and one turns everything into a single answer.

> **Example:** "Work together on a plan for a street party for 60 people." One agent works out the budget, one the food, one the permits. Each reads what the others wrote and points out what is missing. You get one plan.

![The app on a phone: the screen "Who does what" lists what each agent works on right now, shows in bars how much each one did, and has the choice Less, Normal or More for every agent](docs/images/who-does-what.png)

## What it can do

- **One box for all your subscriptions.** Auto sends a question to one agent or to a team. Or you choose: one agent, several side by side, or one after the other.
- **Teamwork you can follow.** The agents plan, ask each other questions, check each other's parts, and fix what was found. You can look at the plan first.
- **Who does what.** See what each agent works on and how much it did. Stop one, hand its part to another, or let it do more or less.
- **Your AIs.** One page for each of them: how full its subscription is, where the provider tells, what it did, what it may use, and what it remembers.
- **They remember what you want.** Say once "Answer in British English", and all of them keep to it. You see every line, and one tap deletes it.
- **File changes that you approve.** Agents suggest them, you look at each file, and what you applied can be undone for 90 days.
- **A library** of roles, skills, and workflows for tasks where one typed line is not enough. You can change every word and add your own.
- **Scheduled tasks.** Your Mac asks a question by itself at the times you choose, such as a short briefing every morning.
- **Other AIs.** Link a free model on your own Mac with Ollama or LM Studio, or one of a company with your own key, such as DeepSeek or Qwen. It answers and sits in teams like the four.
- **Connections** to services that you use, such as Notion, Linear, or GitHub. Agents look things up there. Before one changes something, your phone asks you, unless you allowed it beforehand.
- **Workspaces.** Give your agents a computer of their own, inside your Mac and closed off from it. There they run programs, try out what they made, and hand you finished files, such as a price list as a PDF. They can also work on a copy of one of your projects there. This is new, and off until you [set it up](#workspaces).
- **Your own teams**, text files and PDFs, messages for later, and a search through all conversations.
- **Private access.** The app opens only on devices that you paired, through your own Tailscale network. The answers come from your subscriptions, or from your own Mac; a paid API key is optional.
- **Measured.** A [benchmark](docs/benchmark-live-results.md) tests the teamwork, an exam, and drawings, also with your own accounts.

**What the agents cannot do:** on your Mac they never run commands, and they never write to your folders. Commands run only in a [workspace](#workspaces), if you set one up. Every conversation starts with chat only. For each conversation you can allow web search, reading one project folder, and suggesting changes to the files in it. Agents make such changes in a copy. Your folder stays as it is until you have looked at them and said yes. A [connection](#connections) adds the tools of one service, and you choose which of them. At first nothing is connected, no [other AI](#other-ais) is linked, and there is no workspace. You set up each of them on your Mac, when you want to.

**On this page:** [What it can do](#what-it-can-do) · [A live run](#a-live-run) · [Full deep-tier run](#full-deep-tier-run) · [Try it](#try-it-without-any-account) · [Set it up](#set-it-up-on-your-mac) · [Ask](#ask-a-question) · [Your own teams](#your-own-teams) · [The library](#the-library) · [Scheduled tasks](#scheduled-tasks) · [Find and tidy up](#find-and-tidy-up) · [Who does what](#see-who-does-what-and-steer-it) · [Your AIs](#your-ais) · [What agents may use](#what-agents-may-use) · [File changes](#let-agents-suggest-file-changes) · [Connections](#connections) · [Workspaces](#workspaces) · [Other AIs](#other-ais) · [Update](#update) · [When something is wrong](#when-something-is-wrong) · [Your data](#your-data) · [Technical part](#technical-part)

---

## A live run

On 30 December 2026 the benchmark ran with the real programs of Claude, Antigravity, and Grok, signed in. ChatGPT was not in this run. There were 54 tasks: 48 passed, 2 were wrong, and 4 had no usable answer. No task hit a quota, a timeout, or a missing login.

This is a small sample: 3 tasks per entry. The 95% intervals overlap, so the run does not show that one agent or way of working is better than another.

![Drawings from the live run: a pelican on a bicycle, a hedgehog with a kite, and an octopus at a piano, by each agent alone, by Auto, and by Work Together. Work It Out produced no picture.](docs/images/benchmark-live-drawings.png)

Automatic checks only say whether a drawing is a valid SVG. Compare the pictures yourself. Work It Out wrote a review of the three drafts and did not put an SVG in the final reply, so those three cells are empty. This was repaired afterwards, see below.

**A drawing, with Auto.** "Generate an SVG of a pelican riding a bicycle." Auto sent it to Claude. The reply was a valid SVG with 23 shapes, in 13.8 seconds, with one model message.

**A correction while the team works.** Work Together wrote a notice for a village bread fair. While the team was working, a correction arrived: the venue is Station Rooms, not Orchard Hall. The notice used Station Rooms, 14:30, and extension 4070, in 34.1 seconds.

Work It Out missed 5 of its 9 tasks. In those cases the final reply was a review of the drafts, rather than the drawing, the register, or a single workshop code. It did pass all 3 exam questions and the correction. Since then its answer starts with the finished work, but the run has not been repeated. Work Together passed all 9 of its tasks, and was the slowest (median 113.2 seconds on a drawing, 142.4 seconds on an exam question).

The [full live results](docs/benchmark-live-results.md) have every table and four examples. The [earlier results](docs/benchmark-results.md) used stand-ins for three of the four agents.

---

## Full deep-tier run

Later on 30 December 2026 the full benchmark ran on the Deep tier: Claude Opus 5.6, Grok 4.6, and Antigravity with `gemini-4-hydrogen-high`. It covered all 297 tasks, which gave 375 results: 349 passed, 11 were wrong, 5 had no usable answer, and 10 were errors that are not counted as wrong.

Auto passed everything it was given: 32/32 exam questions, 22/22 teamwork tasks, and 3/3 drawings. On the exam, Antigravity alone passed 30/30 of the questions it answered, Claude alone 29/32, and Grok alone 29/31. Work It Out passed 30/30 exam questions, but scored 0/3 on drawings and 5/8 on teamwork because its synthesis prompt asks for a review and recommendation rather than the finished artifact (omitting the SVG on all 3 drawings and the register on one recall task), and its comparison table of all three agents' candidate codes tripped the handoff grader on two tasks even though the recommended answer was internally consistent. Work Together passed 2/2 drawings in the original run after its third drawing (octopus playing a piano) timed out at the default 900 s limit; a rerun of Work Together's drawing suite with an 1,800 s timeout passed 3/3, with the octopus drawing finishing in 1,058.6 s (valid SVG, 266 shapes). Most of the remaining errors were Antigravity sending nothing for 2 minutes on two hard code questions.

**Repaired since, but not measured again:** Work It Out now hands over the finished work first. Antigravity may think in silence for 6 minutes instead of 2. The check of the two hand-off tasks now looks only at the two parts of the answer.

The samples are still modest, and most of the 95% intervals overlap.

The [full deep-tier results](docs/benchmark-full-deep-results.md) have the tables, and the [raw files and drawings](bench-results/full-dec30-deep/) are in the repository.

---

## Try it without any account

You need [Node.js](https://nodejs.org/) 22.16 or newer.

```bash
git clone https://github.com/DanielTomaro13/AI-Collab.git
cd AI-Collab
npm ci
npm run dev:mock
```

Open **`http://localhost:5173`** in your browser. The answers are made up, so nothing costs anything and nothing leaves your Mac. This trial has its own data folder (`data-mock/`) and its own port, so it can run next to a real AI-Collab.

Things to try: a short question, a request that starts with "Work together on…", the same with "ask me" (the team asks you something first) or "ask each other" (the agents ask each other), and one of the suggestions from the [library](#the-library). Or tap **Chat only**, switch on **Workspace**, and ask for a price list.

---

## Set it up on your Mac

You need:

- **Node.js 22.16 or newer.** 25 is recommended and is the version in [`.nvmrc`](.nvmrc). `node --version` shows yours.
- **At least one agent**, installed and signed in with your own account. For a team you need two. Without an account, a free model on your own Mac does as well: see [other AIs](#other-ais).
- **[Tailscale](https://tailscale.com/)** on the Mac and on the phone, signed in to the same account. It is a private network between your own devices. The app needs it on the phone, and in the browser on the Mac too.

| Agent | Program | Sign in with |
| :--- | :--- | :--- |
| Claude | `claude` | `claude auth login` |
| Antigravity | `agy` | `agy login` |
| Grok | `grok` | `npm run grok:login` |
| ChatGPT (optional) | `codex` | `npm run codex:login` |

Each step can be done again at any time; nothing is lost by that.

**1. Get the app and its settings file.**

```bash
git clone https://github.com/DanielTomaro13/AI-Collab.git
cd AI-Collab
./scripts/setup.sh
```

It ends with **Setup complete!**. A `WARN` before that is fine: it names a step that is still to come. If it stops with `ERROR`, the line says why, for example that Node.js is too old. Put that right and run the last line again.

Now sign in to your agents with the commands from the table. Grok and ChatGPT get a sign-in of their own for AI-Collab, so run those two in the AI-Collab folder. For Ollama and other AIs, run `npm run ais` there.

**2. Say who may use it.** Three lines in the file `.env` need your values. `npm run doctor` shows the right ones for your Mac, next to **.env** at the end. `open -e .env` opens the file.

```dotenv
TAILSCALE_ALLOWED_LOGINS=owner@example.invalid
ALLOWED_HOSTS=<your-mac>.<your-tailnet>.ts.net
AI_COLLAB_PUBLIC_URL=https://<your-mac>.<your-tailnet>.ts.net
```

The first line is the name of your Tailscale account, usually your email address. If it shows no values, open the Tailscale app, sign in, and run it again. Or `tailscale whois $(tailscale ip -4)` shows both names.

**3. Install it as a service.** It then starts by itself when you log in to the Mac.

```bash
npm run deploy:mac
```

It ends with **AI-Collab is running.** and the next steps. If it says that AI-Collab could not start, the reason stands right below. Put it right and run the same line again.

**4. Open it to your own devices** (never use `tailscale funnel`, which opens it to the whole internet):

```bash
tailscale serve --bg http://127.0.0.1:8787
```

It shows your `https://` address. If something else happens:

- **"command not found":** write `/Applications/Tailscale.app/Contents/MacOS/Tailscale` in place of `tailscale`. Or [switch the command on](docs/phone-tailscale-setup.md#1-prepare-tailscale) in the Tailscale app.
- **A link that asks you to enable something:** open it, allow HTTPS, and run the line again.
- **Another app already uses port 443:** step 3 tells you so, and shows the line to use instead.

**5. Check everything.**

```bash
npm run doctor
```

**Service on this Mac**, **Tailscale Serve**, and the three **.env** lines should say `PASS`. For `WARN` and `FAIL`, the line below says what to do. After a change in `.env`, [restart the app](#update).

**6. Connect your phone.** Switch Tailscale on on the phone. This line shows a QR code and a PIN. They work once, for five minutes.

```bash
npm run auth:pair
```

Scan the code with the phone, then add the page to the Home Screen: in Safari with **Share → Add to Home Screen**, in Chrome with **⋮ → Install app**. On the Mac, open the same `https://` address in Safari and choose **File → Add to Dock**.

- **The page does not open:** is Tailscale on, on both devices? Is everything in step 5 right?
- **It shows only a line with `FORBIDDEN_HOST`:** `ALLOWED_HOSTS` or `AI_COLLAB_PUBLIC_URL` is not the name of your Mac (step 2).
- **It says "Your Tailscale account":** the account of the phone is missing in `TAILSCALE_ALLOWED_LOGINS` (step 2).

The [phone guide](docs/phone-tailscale-setup.md) has every step in detail, notifications, a shortcut for the iPhone's Action button, and what to do when port 443 is already taken.

---

## Ask a question

Type and send. The button **Auto** next to the prompt decides who answers; tap it to choose yourself.

| Choice | What happens | Good for |
| :--- | :--- | :--- |
| **Auto** | Picks the best agent, or a team when you ask for one or the task has several parts. | Everyday use |
| **Work Together (Team)** | A plan, parts, checks, and one answer. | Bigger tasks |
| **Single Model** | The one agent you pick answers. | A quick question to a favourite |
| **Ask Selected** | Everyone you pick answers, side by side. | Comparing |
| **Work It Out** | They write apart, check each other, and settle on one answer: the finished work first, then how much they agree and who sees it differently. | Decisions |
| **Relay** | One agent after another, each with its own job. | Draft, criticise, improve |

- **After an answer** you can go further without asking again: **Ask the whole team →** after a single answer, **+ Ask …** for one more opinion, **Work It Out →** to let several answers be weighed against each other.
- **Name an agent** to ask it directly: `@claude`, `@grok`, `@antigravity`, `@chatgpt`, or `@all`. An AI that you [linked](#other-ais) is called by the name that you gave it, such as `@study`.
- **Add a note** while a team works. Everyone who starts a step after that reads it, and it counts more than the first request.
- **Pictures:** up to three per message. ChatGPT can look at them with its subscription, and an AI that you linked can when its model is able to. The others need an API key, and the message then costs money; without a key it is refused. In a conversation with a [workspace](#workspaces) every agent gets them there as files.
- **Text files and PDFs:** up to three per message, for every agent and without an API key. More about them [below](#text-files-and-pdfs). Files of any other kind need a [workspace](#workspaces).
- **A message for later:** write the next one while an answer is still being written and tap **Send when this answer is done**. When an agent is at its limit, the button says **Send when Claude is back**, with the time.
- **Ask again:** the three dots on a message of yours copy it, put it back into the message box (**Change and ask again**), ask another agent the same, or [repeat it regularly](#scheduled-tasks). **Try again** stands below a team, a Work It Out, or a Relay that was stopped, failed, or cut off by a restart. A Relay goes on after its last finished step; the others start from the beginning.
- **Brief**, at the top, holds goals and decisions that every agent should know in this conversation.
- **Quality**, behind **Auto**, is Fast or Deep. Deep uses stronger models or lets them think longer.

Closing the app does not stop the agents. They go on, on your Mac.

### Text files and PDFs

- **Text files** are, for example, `.txt`, `.md`, `.csv`, `.json`, and source code, up to 500 KB each. Word and Excel files can only be added in a conversation with a [workspace](#workspaces). Everywhere else, save them as a PDF or a CSV first.
- **PDFs** can have up to 30 MB. Your phone or Mac reads them itself, so only their text is sent, with a mark at each page. A locked PDF asks for its password, which is saved nowhere. An iPhone needs iOS 18 or newer for this.
- **Scanned pages** have no text, and the app does not recognise letters in pictures. It offers to send up to three pages as pictures, for an agent that can look at pictures.
- **Long files are shortened.** The files of one message give the agents about 48,000 letters in total: of a text the beginning and the end, of a PDF whole pages from both. The app says so. Tap the file in the conversation to see exactly what the agents got.

### Messages for later

One message can wait in each conversation. You see it on all your devices and can change or cancel it. It is sent once, by your Mac, however the answer before it ended, so also after **Stop**. The Mac has to be on; after a restart the message goes on waiting. It never moves to a paid API because of the waiting.

It keeps the choices of the moment you wrote it: the agents or team, web search, and the folder. If you allow less in the meantime, it is not sent. The app then says why and keeps your text.

---

## Your own teams

A team keeps who takes part, how they work, and what each agent does. You make it once and start it with one tap, on every device.

1. Tap **Auto** and then **Make your own team**. When you have one already, tap the button beside **My teams** and then **New team**. Or choose agents and a way of working there as usual and tap **Save as my team**.
2. Give it a name, and each agent a job in your own words, such as "writes the text" or "checks numbers and sources". A job can stay empty. The ideas in **My teams** are ready to use.
3. Save it. It then stands on the first page of a new conversation and in the menu behind **Auto**.

- You can keep 30 teams. A team can also hold the quality, web search, and a project folder.
- What you change in a conversation counts only there. The saved team stays as it is, and a conversation keeps its team when you change or delete it later.
- When somebody of the team is at a limit, the others work without them. In a Relay, others of the team do the steps of an agent that is not ready, and the app says who does them.
- A message for later, **Try again**, and **Change and ask again** keep the team that the question was asked with.
- A job never allows an agent more. A team also never switches on **Suggest file changes**; choosing a team with another folder switches it off.

---

## The library

22 things are ready to use. Each one shows an example of what you give and what you get.

| | What it does | How long it counts | For example |
| :--- | :--- | :--- | :--- |
| **Role** | Says how an agent works and writes. | It stays on in the conversation. | Editor, Critic, Patient teacher, Troubleshooter |
| **Skill** | Says how to make one kind of result. | Your next message | Read before you sign, Complaint with a deadline |
| **Workflow** | Takes several steps, each done by its own agent. | One message, which costs like 3 or 4 questions | Write, check, finish · Fresh ideas |
| **Scheduled task** | Comes back by itself. | Until you pause it | Morning briefing, Dinner plan for the week |

![Three screens on a phone: a new conversation with three suggestions under "Ready to go", the library with its list, and the finished rota of the workflow "Write, check, finish" with the steps below it](docs/images/library.png)

1. In a new conversation, tap one of the suggestions or **See all 22**. Everywhere else, **Library** is beside **New conversation** in the list of your conversations, and in the menu behind **Auto**.
2. Tap what you need. It then stands above the message box, with **Take off** beside it. A [scheduled task](#scheduled-tasks) opens its settings instead. A tap never sends anything.
3. Write your question and send it.

- **The round button beside each one** opens a page about it: an example, who does the work, and what it needs. In **Your two lines** you can write what it should always know, such as "I run a small bakery". **See and change every word** opens its text, and **Back to the original** takes your changes back.
- One role and two skills can be on at once. **Keep it on** keeps a skill for the whole conversation.
- **A workflow** says before you send who does which step. You read the last text; the others are below it under **How it came about**. You can close the app while it works. If a step fails, the workflow says why and keeps what is done, and one tap goes on.
- **Make your own**, at the bottom of the library: a name and two lines are enough. More is in the [guide](docs/library.md). A skill from somebody else can be taken over [from a link](#skills-and-plugins-from-somebody-else).
- **It never lets an agent do more than you have allowed.** When something needs web search, a project folder, or a connection, the app says so, and you switch it on.
- For a reply, a summary, or a translation, just ask. Nothing ready-made did that better when it was [measured](docs/library-results.md). Only Claude models were tried so far.

### Scheduled tasks

![Three screens on a phone: the settings of the scheduled task "Morning briefing", its conversation with the results of two mornings, and the list of scheduled tasks in the library with a switch for each](docs/images/scheduled-tasks.png)

1. Tap a scheduled task in the library, such as **Morning briefing**. Or tap the three dots on a question that you have asked already, then **Do this regularly…**
2. Say what it is about, and choose when. If it needs web search, as the briefing does, switch that on too. The box **What will happen** says how many questions a month that takes and what the task may do.
3. **Try it once** shows you a result now. **Switch it on** starts it. Allow notifications when the app asks, so that you hear of the results.

The results come into one conversation of their own. **Different next time…** below the newest one takes a wish, such as "shorter", and keeps to it from then on. You can also just write below a result; the next one takes it into account.

**What it needs from your Mac:** it has to be on, signed in, connected to the internet, and awake. Without the internet only a [linked AI](#other-ais) on your own computer can do a task. AI-Collab cannot wake your Mac. A MacBook sleeps when its lid is closed or when it runs on battery. If the Mac slept, the task runs when it wakes, as long as that is not too late; you choose how late. Otherwise the app says what was missed and why, and offers **Do it now**.

**What it may do:** search the web, if you switch that on, and read one project folder, if you choose one. It can also use what you have [connected](#in-a-scheduled-task), when you say yes to that in advance. It never changes files and never uses a paid API.

**What it takes from your subscriptions:** all tasks together ask at most 30 questions in 24 hours. An agent whose subscription is more than 85% used is left for you.

**A task pauses by itself**, and the app says why, when it failed three times in a row, when you have not opened its last 10 results, when you archive or delete its conversation, or when something it needs is gone or switched off. It also pauses when the device that switched it on is signed out. Every device has to be connected again after 30 days. If you do that in the same browser, its tasks go on by themselves, except those with a connection: they wait for a new yes.

**Pause all** in the library stops all of them at once.

---

## Find and tidy up

- **Search:** the field above your conversations finds words and parts of words in titles, questions, and answers, in any language. Words between quotes stay together. All words have to be in one conversation. A tap opens it at that place. Searching needs your Mac, and it does not look into the files you added.
- **Archive** puts a conversation out of the list without deleting it. It is in the tab **Archived**, the search still finds it, and a new message brings it back.
- **Tap the title** of a conversation to rename it, pin it, save it as a text file, archive it, or delete it.

---

## See who does what, and steer it

**While agents work** you see a line for each agent and a bar for each step: planning, writing, checking, fixing, the final answer. A thin line means it is waiting. Tap a bar to read what was written and how long it took. Below stands how much each agent did, by time, text, or steps. After a team has finished, this is in **How the team did it**.

**The button with the bars at the top** opens **Who does what** for all conversations. It shows how many agents work in this conversation. `2+` means that others work in another conversation too, a dot that they work only there, and `!` that another conversation waits for you. The screen has three parts:

- **Now:** who works on what, in which team, who waits for whom, and whether something waits for you. Runs that wait for you come first and have a button that leads there.
- **How much:** what each agent did in this chat, today, in 7 days, or in 30 days.
- **Who should do more or less:** the choice **Less**, **Normal**, or **More** for each agent. The same choice is on its page under [Your AIs](#your-ais), next to how full its subscription is.

You can step in at any time:

| You want to… | Do this |
| :--- | :--- |
| give a part to another agent | **Give to…** on that part. The new agent gets the text written so far. This works for parts of a team that are waiting or being written. |
| stop one agent | **Stop** on its step. The others go on, and another agent may take over its part. |
| spare an agent, or use it more | **Less** or **More**. With Less it does not lead a team and gets at most one part, as long as others can do the work. With More it is the first choice for the lead and for extra parts. |
| see the plan before the team starts | **Check the team's plan first** (Never, Deep runs, or Always), in the menu behind **Auto**. New conversations use Deep runs. |

Less and More guide Auto and team plans. An agent that you pick or name yourself always takes part. An agent whose subscription is more than 85% used is spared too, and the app says so.

**The plan.** When the team shows you its plan, you can give a part to someone else, remove parts, add a note, press **Start**, or **Let one AI answer**. The team can also ask you up to three questions, and says what it assumes if you do not answer. Unless you chose Never, it waits for your answers also in Fast quality. After five minutes it starts by itself, unless you tap **Wait for me** or have begun to change something.

**Up to four parts.** Auto puts at most three agents on a team. Choose **Work Together (Team)** or write `@all` and all four can take part, each with a part of its own when the task has that many. If somebody gets no part, the app says so.

**Questions between agents.** An agent can ask a teammate something when its part is written. The answer comes before the check, and you can read both in **How the team did it**.

---

## Your AIs

**Your AIs**, at the foot of your conversation list, has everything about each of them in one place. A tap on a name above an answer opens the page of that one.

- **The list** says who is ready, who is at work and in which conversation, and how full each subscription is. Below are what they all know, your project folders, and **Add an AI** with the lines for your Mac.
- **The page of one AI** says how full each of its limits is and what it did lately, also what ran by itself. There you choose **Less**, **Normal**, or **More**, and [what it may use](#what-agents-may-use) at most. You also see its models and what it remembers.

![Three screens on a phone: the list "Your AIs" with the state of each one and how full its subscription is, the page of Claude with its limits and what it did, and the page "Remembered" with a sentence that waits for a yes and the lines below it](docs/images/your-ais.png)

### What they remember

Something that should hold in every conversation, such as "Use euros" or "The shop is closed on Mondays", you say once.

- **Write it down:** open **Remembered** in **Your AIs** and tap **Add something**. Or tap the three dots on a message of yours, then **Remember this**. One short sentence each, for all AIs or only for one.
- **Or let the app suggest it:** switch on **Suggest things to remember** on the same page. After an answer the app can then ask whether to keep a sentence that you typed. This is off at first, and nothing is kept without your yes. What you said no to is not suggested again, and after three noes in a row the app stops by itself.
- **You see all of it.** Tap a line to change or delete it. **What goes along with the next question**, on the page of each AI, shows word for word what it gets.
- **Not in every conversation?** Tap **About you** in **Your AIs** and switch off **Use what is known about me**. Then neither the lines nor the notes about you go along in the conversation that is open.
- **Your question counts most.** After it come the brief, role, and skill of the conversation, then these lines, then the notes about you.
- **There is room for 3,000 characters for each AI.** All lines always go along; only a small AI that you linked gets fewer, and then the app says so. When it is full, you delete something. Longer instructions belong in a role or skill in the [library](#the-library).
- **Write no passwords here.** The lines go to the company of every AI that they are for. More is in [what is remembered](SECURITY.md#what-is-remembered).

> [!NOTE]
> How often the AIs find something to suggest was not measured with real accounts yet. **Remember this** always works.

---

## What agents may use

Tap the button beside **Auto** (it says **Chat only** at first) to switch on **web search** or to choose one **project folder**. It counts from your next message.

| Agent | Web search | Read project files | Suggest file changes |
| :--- | :--- | :--- | :--- |
| Claude | Yes | Yes | Yes |
| Grok | Yes | Yes | Yes |
| ChatGPT | Yes | Only where changes are on: the app sends it files as text | Yes |
| Antigravity | Yes | Yes | Yes |

An AI that you [linked](#other-ais) cannot search the web or open a folder. Where changes are on, the app sends it files as text, as it does for ChatGPT.

The same button switches on your [connections](#connections), once you have some, and the [workspace](#workspaces), once you have set that up. A workspace never goes together with a connection. A project folder goes into it [only as a copy](#a-project-in-a-workspace), after your yes.

The page of each agent under **Your AIs** sets the most it may ever use. The choice in the conversation cannot go beyond that. Web search and project files are allowed there at first for all but Antigravity. Suggesting file changes is off at first for everyone, and an agent needs its project files switched on for it.

- **Taking something away counts at once.** When you lower a limit under **Your AIs** or remove a folder on the Mac, an answer that is using it stops within seconds. **Retry** asks again with what is still allowed, and a team goes on by itself with what is left. A folder that cannot be reached for a moment ends nothing.
- **Folders are added on the Mac only:** `npm run projects -- add <folder>`. `npm run projects` lists them and says what agents may do there. The phone can choose from this list. Your home folder, hidden folders, and the app's own data are refused.
- **Files with passwords or keys stay closed**, such as `.env`, `*.pem`, and SSH keys. Antigravity has no way to list a folder, so it gets the names of up to 300 files in it.
- **Web search and a project folder together** mean that words from your files could end up in a search. The app says so when both are on.
- **Every answer shows what was used:** searches, files read, refused attempts, and links to sources.

`npm run doctor -- --check-access` tests with a harmless file that every installed program keeps to these limits. It also asks each agent for three small changes to test files. Run it before you give access, and again after a program was updated. It takes up to three short questions per agent. If it warns that fewer than three changes were right, look at what this agent suggests with extra care.

---

## Let agents suggest file changes

Agents can suggest changes to the files of a project folder: new text, new files, moved and deleted files. They work on a copy, which is removed when they are done. You look at every file and decide.

**Switch it on.** All three places are off at first, and all three must be on:

1. **On the Mac, for the folder.** If it is not in the list yet, add it with `npm run projects -- add <folder>`. Then open it for changes, with its name from the list:

   ```bash
   npm run projects -- changes <name> on
   ```

   This cannot be done from the phone.
2. **For each agent:** tap **Your AIs**, then the agent, and switch on **Suggest file changes**. **Project files** has to be on as well.
3. **In the conversation:** tap the button beside **Auto**, choose the folder, and switch on **Suggest file changes**. The button then says **Changes:** and the name of the folder. Choosing another folder switches it off again.

**Ask one agent or a team** for what you want, such as "Add a page with opening hours". In a team each file belongs to one part, and the others check the changes. Where several agents answer side by side, work it out, or take turns, they only read.

**Look and decide.** Below the answer a card says how many files each agent changed.

1. Tap **Look at the changes**. Files that need a closer look come first, for example one that can start programs.
2. Go through them one by one. **Before** is the old text, **After** the new one. **Good** keeps the change, **Leave out** leaves your file as it is, and **Ask for a change** goes back to the message box.
3. Tap **Apply … files** and then **Yes, apply**. Only now does the app write to your folder, and only what you looked at. Nobody has run or tested the changes before that.

You can stop in the middle and go on later, or tap **Throw everything away**; your folder then stays as it is. Looking at the files needs your Mac: their text is never saved on the phone.

**Undo** puts the files back as they were, for 90 days and as long as nobody has changed them after that. It also works on the Mac, even when the conversation was deleted:

```bash
npm run projects -- applied
npm run projects -- undo <number>
```

The first line lists the changes that are in your folders, with their numbers.

**Switch it off** with `npm run projects -- changes <name> off`, or for one agent on its page under **Your AIs**. That counts at once, also for an answer that is being written.

**What is not possible:**

- Agents never run commands on your Mac, not in the copy either. So they cannot start or test what they changed. Run your own tests after you apply, also those that an agent wrote. In a [workspace](#a-project-in-a-workspace) they can run them, on a copy of the project.
- Files made for passwords or keys never get into the copy and are never written. The app knows them by their name, and keys also by their look, so a short password in an ordinary file such as `config.yml` can be missed. The same goes for links, files over 2 MB, files that are not text, folders that tools fill (such as `node_modules`), and the settings of agent programs.
- Other hidden files, whose names start with a dot, are never changed, except a few harmless ones such as `.gitignore`.
- No setting, team, or waiting time says yes for you.
- ChatGPT gets the text of files only where changes are on. With reading alone it sees nothing of the folder.
- A paid API gets nothing from your folder and cannot suggest changes.
- An AI that you [linked](#other-ais) is treated like ChatGPT: it gets the text of files only where you allow it to suggest changes, on its page under **Your AIs**. When it is one of a company, these texts go to that company.
- A folder with more than 20,000 files or 200 MB is too big to copy, not counting what is left out anyway. Then the agents only read.

---

## Connections

With a connection your agents can use a service that you use too: look something up in your notes, or add an issue to your project after you said yes. Other apps call these connectors, MCP servers, or plugins.

Nothing is connected at first. You connect a service on the Mac. Your phone switches it on in a conversation, and asks you before an agent changes something.

![Three screens on a phone: "What agents can use here" with a switch for each connection, the question "Claude wants to use Notes" with everything that would be sent and the buttons "Allow once" and "No", and the finished answer with a line for each step](docs/images/connections.png)

> [!NOTE]
> **How far this was tried:** the whole way was tested with a stand-in service, and the programs of all four agents with stand-ins for their models. No service was tried with a real account yet. The [table below](#which-services) says how far each one was seen to work. Start with something that is not important.

### Connect a service

In the AI-Collab folder on your Mac:

```bash
npm run connections
```

This opens a page in your browser. Keep the Terminal window open while you use it.

![Two pages on the Mac: the list of connections with a question that waits, and the tools of the connection "Notes", each with the choice Off, Asks first, or Runs without asking](docs/images/connections-mac.png)

1. Press **Connect a service** and choose one. For a service that is not in the list, choose **Another address** and enter the address for "MCP" from its help page.
2. **Sign in.** The page says which site you go to. There you choose what your agents may see, and you come back by yourself. A few services give you a **key** instead, for example GitHub; the page says how to get it. Your sign-in or key stays in a file on this Mac that only you can read. Agents never get it.
3. **Choose what agents may do.** Each tool of the service is **Off**, **Asks first**, or **Runs without asking**. At first every tool asks you. One tick lets all tools that only look things up run without asking.
4. **Choose who may use it.** Nobody is ticked at first; **All four** takes everybody.
5. **Let your phone say yes**, [once for each phone](#let-your-phone-say-yes). Without that you cannot switch a connection on.

It is then connected, and still off in every conversation until you [switch it on there](#use-it-in-a-conversation).

- **Is each tool in the right group?** At first a tool counts as only looking things up when the service says so and its name fits, such as "search" or "list". AI-Collab cannot check that. Read the list once, and correct it with **Only looks things up**.
- **When a service changes a tool** or adds one, that tool is off until you have looked at it on this page.
- **The page closes by itself** after 30 minutes without use. Its address works only on this Mac and only until then. Do not pass it on.

### Which services

| Service | You need | Seen to work so far |
| :--- | :--- | :--- |
| DeepWiki, Context7 | nothing | They answered. |
| Notion, Linear, Sentry, Airtable, Hugging Face | to sign in | Up to their sign-in page |
| Todoist, Atlassian (Jira and Confluence), Stripe, Cloudflare | to sign in | Not tried |
| GitHub, Zapier | a key | Not tried |
| Others, with **Another address** | what they ask for | Not tried |

**These do not work at the moment:**

- **Figma, Vercel, and Canva** let in only apps they know.
- **Google and Slack** want you to have a developer account of your own.

### A program on your Mac

Some connections are small programs that run on your Mac, for example to read one of your folders. They come from npm, a public collection of programs.

1. Choose **Connect a service → A program on this Mac**.
2. Enter its name, or paste the whole line that begins with `npx` from its help page. Say which folder it may read, whether it may use the internet, and its key if it needs one.
3. **Look at it first** shows who published it, when, and what it will be allowed to do. **Install and start** gets it from npm. Then you choose its tools as above.

The program is locked in by the sandbox of macOS. It can read the one folder that you choose, and never change it. It cannot see your other files or the data of AI-Collab, and cannot start other programs. With the internet switched on, it reaches every address on the web and also devices in your home network. AI-Collab has not checked any of these programs, so install one only when you trust who publishes it.

**These programs do not work:**

- programs for mail and for databases, because only the two ports of the web are open
- programs that have to run a step of their own while they are installed, because AI-Collab never allows that
- programs that start other programs or open a browser
- programs written in Python (`uvx`), from Docker, or from a file of your own

### Bring over what you already use

**Found on this Mac** lists what is set up in Claude, Claude Code, Codex, and Cursor on this Mac. **Bring over** takes the name and the address, or the program with its settings. It never takes a key or a sign-in: you sign in once more, so that AI-Collab has a key of its own. Nothing changes in the other apps.

What you connected in your account at claude.ai or ChatGPT is not on your Mac, so it is not in this list. Connect it here as a new one.

### Skills and plugins from somebody else

A skill is a text that tells agents how to do something. A plugin holds several skills and roles, and often a service.

1. Open **Skills and plugins** on the same page. Paste the link of a public project or skill, for example from GitHub, or the path of a folder.
2. Read the texts. They are not from us, and your agents will follow them. Signs that nobody can see are made visible.
3. Tick what you want. It is then in the [library](#the-library) of the app, with the place it came from.

- Programs and hooks in a plugin are left out, and never run. A skill that needs them may not work here; the page says so.
- The services of a plugin are listed there, and you connect them one by one.
- Nothing is updated by itself. **Look for a newer one** shows you what changed.

### Let your phone say yes

A connection is switched on, and a question answered with yes, only by you: with Face ID, Touch ID, or the code of the device. Set this up once for each device.

1. On the page on your Mac, open **Let a phone say yes** and press **Show me the number**.
2. On the phone, open **Library → Connections**, enter the number, and tap **Set up Face ID**. On a Mac the button is **Set up Touch ID**, on Android and on an iPad only **Set up**.

- The number works for ten minutes and for one device.
- In a browser on the Mac it works at your `https://` address or at `http://localhost:8787`, not at `http://127.0.0.1:8787`.
- It ends when the device is signed out. Set it up again after you connect the device again.
- Every device can say no, also without this. The page on your Mac shows the questions too, and there you can say yes without a phone.

### Use it in a conversation

Tap the button beside **Auto** and switch the connection on. Your phone asks for Face ID. It counts from your next message and only in this conversation.

**When an agent wants to use a tool that asks first**, a card shows the tool and everything that would be sent. Your phone gets a notification.

- **Allow once** does exactly what stands there.
- **No** refuses it, and **No, and say why** tells the agent what to do instead.
- **Always in this conversation** lets this tool run here from now on, whatever it sends, apart from the unusual cases below. To take that back, switch the connection off and on.
- Without an answer the agent goes on after ten minutes without this step.

**A tool that runs without asking** still asks you when something is unusual, for example: the text looks as if it holds a password, it holds a mail address that you did not name in your question, it sends a lot of text only to look something up, or the agents already got something for the same question from another connection, from your project folder, or from an AI that you [linked](#other-ais). Only the same question counts, and not earlier ones of the conversation. The card says why. After **Always in this conversation** all of this is still a reason to ask, except what the agents got from elsewhere.

**A change that was already made** is not made a second time without asking, also after **Always in this conversation**. When the connection breaks off in the middle of a change, the app says "It may have been done. Look there before you try again." and does not repeat it.

**Only an agent that works alone can change something:** one agent, the steps of a Relay, and the parts of a team. When several agents answer the same question, they only look things up.

**Below the answer** a line for each step says what was used and what you allowed. Tap it to see what was sent and what came back.

### In a scheduled task

Something that is connected can be chosen in the settings of a [scheduled task](#scheduled-tasks), below its folder. Nobody is there to be asked when the task runs, so it only gets the tools that **run without asking**. You choose those on the Mac.

- **Before it is switched on, or tried once,** the app asks **Is this all right without you?** It names each connection, what the task may look up there, and what it may do there. You say yes with Face ID. When you give the task more to use later, the app asks again.
- **With two connections, or with one and a folder or web search,** it also says what can end up where. This is the moment to think about it, because nobody asks later.
- **Whatever else would need your yes is left out,** and the result says so. A tool that asks first does not exist for the task.
- **The same change can be made again the next time,** such as one new line each morning, but not twice for the same time. When nobody knows whether a change was made, the task leaves it out from then on. Look in the service, then tap the step below the result, and **I have looked. It may do it again**.
- **The yes belongs to the device that gave it.** When that device is signed out, also after 30 days, the task pauses and waits for a new yes. You can change its words, its times, and its wishes on another device, but the yes stays with the first one.

### Take it back

- **In one conversation:** switch it off with the button beside **Auto**.
- **Everywhere, from the phone:** in **Library → Connections**, tap the connection and then **Switch off**. There you can also take it away from an agent, or let a tool ask again. The phone can only allow less; to allow more, use the Mac.
- **On the Mac:** `npm run connections -- off all` stops all of them at once, and `npm run connections -- off <name>` one. `npm run connections -- list` shows what is connected. **Remove** on the page also deletes the key or sign-in from your Mac. To end the access on the other side, look in the settings of the service.

### Good to know

- **What an agent reads in a service goes to the company of that agent**, like your question. What it asks goes to the service.
- **A text in a service can try to give an agent instructions.** Read what a card shows before you allow it.
- A paid API and the AIs that you [linked](#other-ais) cannot use connections. The programs have to be new enough: Claude Code 2.1.120, Codex 0.180.0, Grok 1.0.116, Antigravity 1.5.30. The app says who needs an update.
- Use few tools at a time. The app takes up to 60 in one conversation, and hints at it from 26 on: agents choose better with fewer, and every answer uses less of your plan.

---

## Workspaces

A workspace is a computer of their own for your agents, inside your Mac: a small Linux with its own kernel. There they install and run what they want, without asking you for each step. So they can try out what they made, put it right, and hand you the finished file, such as a table that adds up or a page to print. The workspace is closed off from your Mac: they cannot get from there to your files, your sign-ins, or the other devices in your home.

![Three screens on a phone: "What agents can use here" with the workspace switched on and two projects to choose from, an answer with the two finished files under "Made for you", the five steps below it and the button "Go back", and the list of workspaces with their size and the button "Stop everything"](docs/images/workspaces.png)

> [!NOTE]
> **New. Tried by us on Linux only.** On a Mac no workspace was started yet; we could only check there that the lock around its program lets it begin. The real programs of the four agents were tried with a folder in its place and stand-ins for their models, so no real AI has worked in one yet. The same goes for a project in a workspace and for **Go back**: nobody has tried either of them on a Mac. Start with something that is not important, and [tell us](https://github.com/DanielTomaro13/AI-Collab/issues) what does not work.

### Set up workspaces

**What it needs:** a Mac with an Apple chip, macOS 14 or newer, and 10 GB of free space. On Linux it needs virtualization (`/dev/kvm`). It costs nothing, and you sign up nowhere. In the AI-Collab folder on your Mac:

```bash
npm run workspaces
```

1. This opens a page in your browser. It says whether your Mac can do it, and what is missing if not. The button **Make it for …** names your agents that can use one. **Choose who, and how big** lets you pick.
2. It loads about 460 MB, once. Then it starts a first workspace and tries from the inside whether that is closed off. A list shows each step, and **Stop** leaves nothing behind.
3. When it says **Your workspaces are ready**, you are done. They are still off in every conversation. When something can be reached that should not be, nothing starts, and the page says what it is. [What to do then](docs/troubleshooting.md#they-stay-closed).

### Work with one

1. In the app, tap the button beside **Auto** (it says **Chat only** at first) and switch on **Workspace**. It counts from your next message, and only in this conversation.
2. Add files if you like: any kind, up to ten per message with 25 MB each. Say what you want to have at the end, and send.
3. You see who is at work there and on what. **Stop** ends it. You can also close the app; your Mac goes on.
4. Below the answer, **Made for you** has the finished files, with **Open** and **Save**. **In the workspace** shows each step, and how much was sent to the internet.

- **Let … try it**, below an answer, hands the same files to another agent.
- **Go back**, below the newest answer, makes the workspace like it was before that answer. **Undo** takes that back, and **Go back and try again** asks the question once more (not after a Relay). For older answers it is on the page of the workspace, which has the newest 5 moments for up to 14 days. What was sent out or done on the internet, the files under **Made for you**, and what you applied on your Mac stay as they are.
- **One AI, Auto, or a Relay** can use it. A team, Ask Selected, and Work It Out answer without it, and so do scheduled tasks, a paid API, and the AIs that you [linked](#other-ais).
- **Each conversation has its own**, and what lies in it stays for the next question. One is awake at a time; a second question waits, or you tap **Answer without it**. One answer can work for up to 60 minutes, and **Go on** continues.
- **Your AIs → Workspaces** lists all of them. There you look at the files, tap **Start fresh** for an empty one, or delete one. If you delete a conversation, its workspace goes too.
- **To take it back:** tap **Switch all off** in that list, or **Take away** on the page of one agent. That counts at once. On the Mac, `npm run workspaces -- off all` does the same, and `npm run workspaces -- delete all` deletes them with everything that was loaded.

### A project in a workspace

Your agents can work on a copy of a project there, and run its tests. The folder has to be [on your list](#what-agents-may-use), the agent allowed to read project files, and your phone set up to [say yes](#let-your-phone-say-yes).

1. Switch on **Workspace**, choose the folder under **Project in the workspace**, and look at what goes in and what stays out. **Yes** needs Face ID, Touch ID, or the code of your device. The copy goes in with your next question.
2. Switch on **Suggest file changes** if you want something back. The folder and the agent have to be [open for changes](#let-agents-suggest-file-changes). Below the answer a card then shows every changed text file, and whether the tests ran after the last change.
3. You decide about each file, as with [other changes](#let-agents-suggest-file-changes). Until you tap **Apply**, your folder stays as it is.

- **What stays out:** files that may hold passwords or keys, links, folders that tools fill, and the settings of agent programs. Pictures, fonts, and sounds go in only when you tick them, and changed ones come back only when you save them one by one. At most 20,000 files and 200 MB go in.
- **You changed something on your Mac?** **Bring them in** takes it along with your next question. A file that both of you changed stays as the agent has it until you take yours.
- **Take it out** deletes the copy. Changes that are only in the workspace go with it. The moments you can go back to still hold the copy; **Start fresh** deletes them too.

### Good to know about workspaces

- **They have the internet there.** Only give them what may leave your Mac, also as a copy of a project. They use your home's address, so what they do there looks like you.
- **That is why some things stay out:** a connection always, a project until you said yes to a copy of it, and what your AIs know about you until you tap **Let it in**.
- **Space:** each takes only what is written in it, up to 20 GB with the moments you can go back to, and all together 40 GB. When room runs out, the oldest moments go first. A workspace with more than 10 GB in it cannot go back. Deleting files inside gives your Mac no space back; **Start fresh** does.
- **Long work uses more of your plan** than a single answer.
- The program that makes the workspaces, [microsandbox](https://github.com/superradcompany/microsandbox), is young. Closed off does not mean that nothing can go wrong. [What each wall holds, and what it does not](SECURITY.md#workspaces).

---

## Other AIs

Claude, Antigravity, Grok, and ChatGPT are there from the start. You can link up to eight more:

| Where it answers | For example | It costs |
| :--- | :--- | :--- |
| **On this Mac**, or on another computer of yours | Ollama, LM Studio, llama.cpp | Nothing, and your question stays with you |
| **At a company**, with your own key | DeepSeek, Qwen, Hugging Face, OpenRouter, or any address that works "like OpenAI" | Each answer can cost money, up to your [limits](docs/other-ais.md#money) |

![Three screens: the page on the Mac on which a model of Ollama is chosen, the page that says "Qwen3 is linked" with an example of a question, and the answer in the app with "this Mac" and the name of the model below it](docs/images/other-ais.png)

In the AI-Collab folder on your Mac:

```bash
npm run ais
```

1. This opens a page in your browser. Press **Look for AIs on this Mac**, or **Link an AI** for a list.
2. Choose a model, give it a name, and say whether the app may choose it by itself. The page asks it one short question to see that it works.
3. In the app, write `@` and its name in front of a question, or choose it behind **Auto**.

- **The app always says where a question goes:** "this Mac", "your computer", or the company, before you send and below the answer. When only an AI of your own takes part, nothing goes anywhere else.
- **It never puts another AI in the place of one that you chose.** By itself it takes a linked AI only when none of the four can answer, and only when you allowed that.
- **They answer with text only.** They cannot search the web, read a folder, or use connections or a workspace.
- **Only the Mac links, changes, and removes.** The phone switches them on and off. Your key stays in a file on the Mac that only you can read, and goes only to the address for which you entered it.
- **Small models are weak in teams.** One that reads less than about 6 pages at once answers alone.

> [!NOTE]
> **How far this was tried:** the whole way with Ollama, llama.cpp, and small models on Linux. Not with Ollama on a Mac, not with LM Studio, and with no company, because we had no key for one. The [guide](docs/other-ais.md#what-nobody-has-tried-yet) has the details, step by step for somebody who has never used a Terminal, and says what you need for each one.

---

## Update

```bash
npm run db:backup
git checkout -- package-lock.json
git pull
npm run deploy:mac
npm run doctor
```

Run these lines in the AI-Collab folder. In words: save a copy of your conversations, undo what npm may have changed in its own list, get the new version, install it, and check. `npm run deploy:mac` is the same step as for the first installation: it gets the packages, builds the app, and starts the service again. Your `.env` and your data stay as they are.

If you start the app yourself with `npm start`, run `npm ci` and `npm run build` instead of `npm run deploy:mac`, then stop the app and start it again.

**This time:**

- The packages changed. `npm run deploy:mac` gets them. Do not use `npm install`, which can change `package-lock.json`. Then `git pull` stops with "Your local changes … would be overwritten"; the `git checkout` line above puts that right.
- Node.js must be **22.16 or newer**. When you change how Node.js is installed, run `npm run deploy:mac` again, so that the service finds it.
- If your `.env` still has `MAX_OUTPUT_TOKENS=4096`, `WALL_TIMEOUT_MS=180000`, or `STALL_TIMEOUT_MS=60000`, change them to `32000`, `900000`, and `120000`. With the old values long answers are cut off. `npm run doctor` tells you.
- The database gets an upgrade at the first start. AI-Collab makes its own copy first, in `data/backups/`, and keeps the newest three of these copies. If the copy does not work, it changes nothing and says why.
- When your version has the search already, that upgrade is short. If not, the first start also prepares the search. With 2,000 conversations that took about 12 seconds in a test. Until then the phone says that your Mac cannot be reached, and `npm run deploy:mac` can end with "has not answered yet". Do not stop the app in that time; if it is stopped anyway, the next start goes on with it.
- Preparing the search needs free space of about seven times the size of `data/ai-collab.db`, and the database stays almost three times as big as before. With too little space nothing is changed, and the message says how much is needed.
- Nothing new is switched on by the update. No scheduled task runs until you [switch one on](#scheduled-tasks), agents can change no files until you [allow it](#let-agents-suggest-file-changes), no service is connected until you [connect one](#connections), no other AI is linked until you [link one](#other-ais), there is no workspace until you [set it up](#workspaces), and nothing is [remembered](#what-they-remember) or suggested for it until you want that.
- The app now gets up to 30 seconds to stop, so that a workspace can end properly. `npm run deploy:mac` sets that too.
- **Settings is shorter.** What each agent may use, how full its subscription is, signing in again, and your linked AIs are now in [Your AIs](#your-ais), at the foot of your conversation list. **About you and your projects** is in there too. Your choices stay as they were.
- The first page of a new conversation looks different. In place of the four ways of asking it shows three things from the [library](#the-library). The four ways are behind **Other ways to ask**, and as before behind **Auto**. The library has a second tab, **Connections**, and **Your AIs** ends with **Add an AI**. Both only say how to begin.

On the phone, tap **Reload** when the app says that a new version is there.

**After you change `.env`,** restart the app. Settings are read only at the start:

```bash
launchctl kickstart -k gui/$(id -u)/com.ai-collab.server
```

---

## When something is wrong

Run `npm run doctor` on the Mac first. It checks each part and says what to do.

| What you see | What to do |
| :--- | :--- |
| **"Mac unreachable"** or **"Your Mac cannot be reached"** on the phone | Is the Mac awake, and is Tailscale on, on both devices? A closed MacBook sleeps. Until then you can read the conversations saved on the phone. The others say "Only on your Mac". |
| An agent says **Log in** | Sign in again on the Mac with the command from the [table above](#set-it-up-on-your-mac), then tap **I've logged in, try again** on its page under **Your AIs**. |
| An agent says **Resets …** or **Limit reached** | Its subscription is used up until then. The others go on without it. |
| An agent says **Short break** | It failed three times in a row, for example because its service was down. It is tried again after a minute. |
| **"No agent is ready"** | The app says why, and until when an agent is at its limit. Wait, or sign in to another one as above. |
| A team shows a plan and nothing happens | It waits for you. Tap **Start**, or wait until the countdown ends. |
| **Suggest file changes** cannot be switched on | The app shows the command that opens the folder on the Mac. If the switch on the page of an agent under **Your AIs** is grey, this agent cannot do it yet. |
| An AI does not keep to what it remembers | Tap its name, then **What goes along with the next question**. More [reasons](docs/troubleshooting.md#18-what-your-ais-remember) are in the guide. |
| A scheduled task did not run | Its conversation and the list in the **Library** say why, mostly because the Mac was asleep. **Do it now** makes up for it. When it happens at the same time every day, choose another time. More [reasons](docs/troubleshooting.md#15-the-library-and-scheduled-tasks) are in the guide. |
| A scheduled task is paused | Its conversation says why. Put that right, then tap **Go on**. |
| A connection cannot be switched on | The app says why. **Set this device up**: [let your phone say yes](#let-your-phone-say-yes) first. "Update …": the program of that agent is too old for it. More [reasons](docs/troubleshooting.md#16-connections) are in the guide. |
| A connection says **Needs your sign-in or key again**, in the app **Needs your sign-in on the Mac** | Run `npm run connections` on the Mac, open the connection, and sign in again. |
| "**… is not open on your Mac**" or "**… does not answer**" below an answer | The AI that you linked runs on a computer that is off, asleep, or without its program. Open Ollama or LM Studio there, then tap **Retry**. More [reasons](docs/troubleshooting.md#17-other-ais) are in the guide. |
| An AI that you linked **Needs a new key** | Run `npm run ais` on the Mac, open it, and enter a new key. |
| An AI that you linked says **No credit** | Top up your account at that company, then tap **Try again** above the message box. |
| An agent did not use a connection | Was it switched on in this conversation, and may this agent use it? Name it in your question, for example "Look in Notion for…". |
| A workspace **is not closed off**, or nobody could check it | Nothing starts until it is. Run `npm run workspaces` on the Mac and press **Check again**. The page says what can be reached. More [reasons](docs/troubleshooting.md#19-workspaces) are in the guide. |
| An agent answers without the workspace | The app says why below your question. Mostly it may not use one, its program is too old, or the question went to a team. |
| A file is missing under **Made for you** | The answer was stopped, or the agent put the file somewhere else. Look in **Your AIs → Workspaces**, open the one of this conversation, and then **Files**. Or ask for the file again. |
| No notification comes | Look at **Settings → General → Notifications**. On an iPhone the app has to be opened from the Home Screen. |
| **"Not sent. …"** above the message box | A message for later could not be sent, and the line says why. **Put it back** brings your text back into the box. |
| The card with file changes says that the Mac stopped in the middle and the folder cannot be reached | The old texts are kept. Connect the disk with the folder, then tap **Try again** on the card, and the app puts the files back. |
| The phone says **"Your Tailscale account"** | The account that the phone uses in Tailscale is not in `TAILSCALE_ALLOWED_LOGINS`. Add it to that line in `.env`, then [restart the app](#update). |
| The phone asks for a PIN | Run `npm run auth:pair` on the Mac. Five wrong PINs lock a code; just make a new one. |
| The phone still shows the old version | Close the app completely and open it again. |
| Nothing opens at all | `npm run doctor` says whether the service runs. If it does not, `./scripts/install-launchd.sh` starts it again and shows why it could not start. |
| You lost a phone | `npm run auth:revoke` on the Mac signs out all devices at once. Scheduled tasks pause then. |

More problems and their causes are in the [troubleshooting guide](docs/troubleshooting.md).

---

## Your data

Everything is in the folder `data/` inside AI-Collab, on your Mac: conversations, what your AIs remember, your own library, scheduled tasks, and suggested file changes in `ai-collab.db`, pictures and files you added in `attachments/`, the sign-ins and keys of your connections in `connections/`, the addresses and keys of AIs that you linked in `linked/`, files that were made in a workspace or are on their way there in `made/`, what the app compares a project in a workspace with in `bases/`, copies in `backups/`. The workspaces themselves are in a folder of their own, `~/.ai-collab-vm`. What a connection sent back is kept there for 90 days, and goes with its conversation when you delete that; the program of Antigravity also keeps [a record of its own](SECURITY.md#7-zero-standalone-app-pollution). Nothing is stored in your Claude, Antigravity, Grok, or ChatGPT apps, and their conversations are not touched. What you ask goes to the companies of the agents that answer, as it does in their own apps. An AI that you linked on your own computer sends nothing to a company.

The phone keeps a copy of your latest 25 conversations for reading without a connection. What your AIs remember is not in it. It is deleted when you sign out, or when the phone has not reached the Mac for 14 days. If you sign out without a connection, the Mac hears of it the next time the app is open and reaches it.

- **Make a copy:** `npm run db:backup`. This works while the app runs. AI-Collab never deletes these copies, so delete old ones in `data/backups/` yourself. Pictures and files are kept separately, so copy `data/attachments/` as well. On another Mac, put that folder into `data/` there first, then go back to the copy. The sign-ins and keys of your connections are never in a copy; on another Mac, sign in there again with `npm run connections`. The same goes for AIs that you linked: link them there again with `npm run ais`. What is in your workspaces is in no copy, and neither are the moments you can go back to; save what you want to keep.
- **Go back to a copy:**

  ```bash
  ./scripts/uninstall-launchd.sh
  npm run db:restore -- --from data/backups/<file>.db --yes
  ./scripts/install-launchd.sh
  ```

  The first line only stops the service, the last one starts it again. The database you replace is kept as `data/backups/pre-restore-….db`. Files in your project folders stay as they are, except that writing which was cut off is put back first. Messages that waited in the old copy are not sent, and a workflow that was at work then waits for your tap. Scheduled tasks that you have paused or deleted since stay paused. Connections come back without what you have taken away from them since, and one that you removed is switched off. In conversations they are all off, and a scheduled task with a connection waits for a new yes from you. AIs that you linked and workspaces are all switched off, a project goes into a workspace only after a new yes, and what your agents may use never becomes more than it is now. What your AIs remember is as it was in the copy, also what you have deleted since; the command says how much that is.
- **Remove AI-Collab:** `./scripts/uninstall-launchd.sh` stops the service and keeps your data; with `--purge-data` it deletes the data too, with the workspaces and the programs that were installed for your connections. Then delete the folder.

---

## Technical part

### In the terminal

```bash
npm run build && npm link        # once
ai-collab ask -a claude "Summarise this" < notes.txt
ai-collab ask -a study "And you?"          # an AI that you linked
ai-collab council "Which of these two plans is better?"
ai-collab ask --thread <id> "And in one sentence?"
```

It works from any folder while the server runs; `ai-collab --help` lists all commands. Ctrl+C only leaves the terminal and the agents go on. With `--cancel-on-exit` they are stopped.

### How it fits together

```mermaid
flowchart LR
    Phone["Phone or Mac app (PWA)"]
    Shortcuts["iPhone shortcut"]
    MacCLI["Terminal\n(bin/ai-collab)"]
    TS["Tailscale Serve (HTTPS)\nhttps://<your-mac>.<your-tailnet>.ts.net"]
    Server["AI-Collab server\n127.0.0.1:8787 (Node + Hono)"]
    DB["SQLite (0600)\ndata/ai-collab.db"]
    Router["Auto router"]
    Orch["Engine\nTeam / Ask Selected / Work It Out / Relay"]
    SB["macOS sandbox\n(sandbox-exec)"]
    SVC["Services and programs\nthat you connected"]
    WS["A workspace:\na computer of its own (VM)"]
    OWN["AIs that you linked:\nyour own computers, or a company"]
    CL["claude"]
    AGY["agy"]
    GRK["grok"]
    GPT["codex"]

    Phone <-->|"Session cookie"| TS
    Shortcuts -->|"Key for asking only"| TS
    TS <-->|"Loopback + Tailscale login"| Server
    MacCLI <-->|"Loopback + local key"| Server
    Server <--> DB
    Server --> Router --> Orch --> SB
    Server -->|"Only what you allowed"| SVC
    Server -->|"Commands and files, one conversation each"| WS
    Orch -->|"HTTP, text only"| OWN
    SB --> CL
    SB --> AGY
    SB --> GRK
    SB --> GPT
```

Made for macOS: the background service, keeping the Mac awake, and the sandbox around the agents' programs exist only there. Development and the mock mode also run on Linux. Windows is not tested.

### How Auto decides

Auto answers with one model unless the prompt clearly calls for a team, because a team takes several model calls and **Ask the whole team →** is one tap away.

- **You ask the agents as a group.** "Work together on…", "have the team…" (Team); "answer as a council: …", "debate this", "get everyone's view", "second opinion please" (Work It Out); "compare your answers side by side" (Ask Selected); "draft then critique" (Relay). This also works as a short follow-up.
- **The task is a build with several distinct parts**, such as a schema, an API, a UI, and a deployment.
- **Not a reason for a team:** topic words (council tax, a debate, architecture), "everyone" about other people, lists, length, or anything inside pasted code, logs, or quotes.

| Ready agents | What Auto does |
| :--- | :--- |
| **3 or 4** | Picks one, or a team of at most three. |
| **2** | The same, with these two. |
| **1** | This one answers. |
| **0** | Asks an AI that you [linked](#other-ais), when you allowed that. Otherwise it refuses with `422 PROVIDER_UNAVAILABLE`. |

When its rules are not sure, Auto asks a fast model. If that takes longer than `ROUTER_TIMEOUT_MS` (`8000`) or fails, one model answers. `ROUTER_LLM_ENABLED=false` switches this question off. Details are in the [architecture guide](docs/architecture.md#collaboration-modes).

### Subscriptions, paid APIs, and mock mode

| | Subscriptions (`cli`, the default) | Paid API (`api`) | Mock (`mock`) |
| :--- | :--- | :--- | :--- |
| **Cost** | Your existing plans. These answers never count towards the cost limits. | Per token. `MAX_RUN_COST_USD` (2) and `MAX_DAILY_COST_USD` (10) limit it, with estimated prices. | Free |
| **Needs** | The programs, signed in | `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, or `XAI_API_KEY` in `.env`, and `AI_COLLAB_DEFAULT_TRANSPORT=api` or a `*_TRANSPORT=api` per agent. ChatGPT has no API mode here. | `npm run dev:mock` |
| **Pictures** | ChatGPT only. For the others, a message with a picture goes through their paid API when a key is set; otherwise it is refused. | Yes | Yes |
| **Text files and PDFs** | Yes | Yes | Yes |
| **Project folder, file changes** | Yes, where you allow it | No | Yes |
| **Connections** | Yes, where you switch them on | No | For tests only |
| **Workspace** | Yes, where you switch it on | No | A made-up one with `npm run dev:mock` |
| **Isolation** | Chat only unless you allow more, a limited environment, and the macOS sandbox | Plain HTTPS requests, no program is started | Inside the server |

A paid API is used only when you choose it: with **Retry via API ($)** on a failed answer, with a key and a picture as above, or by itself after `AUTO_API_FALLBACK=true`. All settings and their defaults are in [`.env.example`](.env.example).

### Security in short

- **Two locks.** A request from another device needs your Tailscale login and a device that you paired. The server listens only on `127.0.0.1`, and anything that comes through Tailscale Funnel is refused.
- **Limited programs.** The agents' programs get no shell and no way to write files on your Mac. They suggest file changes as text; only the app writes to a project folder, and only what you applied. A scheduled task gets even less: it never changes files and never uses a paid API. On a Mac the sandbox also closes private folders such as `~/.ssh`, `~/Documents`, browser profiles, and AI-Collab's own data.
- **Connections go through the app.** The agents' programs reach no service themselves and never see a key. Each answer gets its own short-lived access to the tools that you switched on. The app checks every step, and a yes needs Face ID, Touch ID, or the code of a device that you set up. An app that you connected elsewhere, for example in Claude Code, stays out.
- **A workspace is a virtual machine** with a kernel of its own. It has no key, no folder of your Mac, and no way into your home network, and the app tries from the inside whether that holds before anything starts. A project goes in only as a copy, after your yes. It does have the internet. [What each wall holds](SECURITY.md#workspaces)
- **AIs that you linked get text and nothing else.** No program is started for them, and they have no tools. Their keys are in files of their own, and each goes only to the address for which you entered it. [More](SECURITY.md#other-ais)
- **A check for keys.** `SECRET_GUARD_MODE=block|redact|warn|off` looks for keys and passwords in messages, added files, profiles, what is remembered, briefs, and your own library before they are stored or sent. It knows the formats of more than a dozen services, not every format. A step in a connection whose text looks like that always asks you first.

Read [SECURITY.md](SECURITY.md) for the limits of all this, what was tested, and how to report a problem. Before several people use one AI-Collab, read [its part on accounts](SECURITY.md#6-personal-single-user-cli-subscription-auth--tos-boundary-vs-multi-user-api-keys).

### What is tested

- **With every change on GitHub:** all unit tests and the app in a browser at phone size, on Linux and on a Mac. The Mac part uses the engine of Safari and the real sandbox, and installs, starts, and removes the background service.
- **When the code around the agents changes:** the real programs of Claude, Antigravity, Grok, and ChatGPT, on a Mac and inside AI-Collab's limits, against stand-ins for their models.
- **When the code of the workspaces changes, and once a week:** a real workspace on a Linux computer with virtualization, from loading to deleting, with attempts to get out, a project in it, and going back. On a Mac only the lock around its program.
- **Not covered:** real accounts and models, a real account at any connected service, a linked AI of a company with a real key, LM Studio, a workspace on a real Mac, a real iPhone or Android phone with Face ID, and the delivery of notifications.

[More about the tests](docs/architecture.md#9-tests)

### Documentation

| Guide | What it covers |
| :--- | :--- |
| [Phone and Tailscale setup](docs/phone-tailscale-setup.md) | Private HTTPS, pairing, installing the app, notifications, the background service, the iPhone shortcut |
| [Troubleshooting](docs/troubleshooting.md) | Fixes for the phone app, Tailscale, the service, sign-ins, the sandbox, the database, scheduled tasks, connections, other AIs, what your AIs remember, and workspaces |
| [Other AIs](docs/other-ais.md) | Ollama, LM Studio, DeepSeek, Qwen and more: linking the first one step by step, what each needs, what it costs, and what nobody has tried yet |
| [Your own roles, skills, workflows and tasks](docs/library.md) | How to write them, in the app or as a file |
| [What the library was measured against](docs/library-results.md) | How often each part was better than one typed line |
| [Architecture](docs/architecture.md) | The server, the ways of working step by step, the library and scheduled tasks, what is remembered, file changes, connections, workspaces, the sandbox, the database, the web app, and the tests |
| [API reference](docs/api-reference.md) | Every endpoint, event, and error code |
| [Adapters](docs/adapters.md) | How each agent's program is run and limited, and how to add one |
| [Benchmark](docs/benchmark.md), [live results](docs/benchmark-live-results.md), [full deep-tier results](docs/benchmark-full-deep-results.md), and [earlier stand-in results](docs/benchmark-results.md) | `npm run bench` compares agents, ways of working, and versions |
| [Security](SECURITY.md) | What is protected and how to report a problem |
| [Contributing](CONTRIBUTING.md) | Working on the code, tests, and pull requests |
| [Changelog](CHANGELOG.md) | What is new |

---

## License

MIT, see [`LICENSE`](LICENSE).

AI-Collab is an independent project. It is not made, supported, or endorsed by Anthropic, Google, OpenAI, xAI, Tailscale, or any of the services and companies that can be connected or linked. Their names belong to them, and their terms apply to your accounts.
