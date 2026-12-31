# Your own roles, skills, workflows and tasks

The library holds texts that tell an agent how to work, so that you do not have to type it again each time.

| | What it says | How long it counts |
| --- | --- | --- |
| **Role** | how an agent works and writes | stays on in a conversation until you take it off |
| **Skill** | how to make one kind of result | one message |
| **Workflow** | several steps, each done by its own agent | one message |
| **Scheduled task** | a question that comes back by itself | until you pause it |

None of them lets an agent use more than you have allowed.

**A role, or something to remember?** One short sentence that should hold in every conversation, for all AIs or for one of them, belongs under **Your AIs**, in [Remembered](../README.md#what-they-remember). Longer instructions, and what only fits some conversations, are a role or a skill.

**In the app:** open **Library** (beside **New conversation**), tap **Make your own**, and choose a kind. A name and two lines are enough. You can also open one that comes with the app and add two lines of your own, change every word, or make a copy.

**As a file:** what comes with the app lies in [`library/`](../library). Add a file there when you want to change what everybody gets. `npm run build` copies the folder, and the app reads it when it starts. The rest of this page describes these files. A skill has the open `SKILL.md` form, so skills written for other programs look the same. To use one of those, [take it over from its link](#from-somebody-else).

## A role

`library/agents/plain-words.md`

```markdown
---
name: plain-words
title: Plain words
description: Answers in short, everyday words.
ask: What would you like to know?
example: What does a mortgage with a variable rate mean for me?
---
You answer for somebody who does not know the subject and reads on a phone.

1. Begin with the answer, in one or two sentences.
2. Then only what the user needs to do something with it. No more than 120 words in all, unless they ask for more.
3. Say each special word in everyday words when you use it for the first time.

If the answer depends on something the user has not said, name it and answer for the most likely case. Write in the user's language.

# Example
The interest you pay can go up or down during the loan, …
```

The lines between `---` are for the app, the text below them is for the agent. What follows `# Example` is shown in the library under "You get" and never sent.

| Key | Meaning |
| --- | --- |
| `name` | The same as the file name: small letters, digits, dashes |
| `title` | At most 40 characters |
| `description` | One sentence for the list, at most 120 characters |
| `ask` | The grey text in the message box, at most 120 characters |
| `example` | What somebody could type |
| `needs`, `helps` | `[web]`, `[folder]`, or a connection by its name, such as `[connection:linear]`: does not work without it, or works better with it. The app says so and switches nothing on by itself. When a workflow needs a connection, the agents that may use it come first |
| `prefer` | Agents, the best first: `[claude, chatgpt, antigravity, grok]`. Leave it out when you have not tried it |
| `speed` | `fast` or `deep` |
| `group` | `code` puts it under "For code projects" |

## A skill

`library/skills/packing-list/SKILL.md`

```markdown
---
name: packing-list
description: Makes a packing list for a trip from the place, the days and the people. Use when the user wants to know what to pack.
metadata:
  ai-collab-title: Packing list
  ai-collab-card: What to pack, by person, and what to do before you leave.
  ai-collab-ask: Where to, how long, and who comes along?
  ai-collab-example: Four days in Bergen in October, two adults and a baby, by train.
---
Make a packing list for this trip.

- One short list for each person, and one for everybody.
- Only what this trip needs because of its weather, its length or the way there. Leave out what everybody packs anyway.
- Then "Before you leave": at most five things to do, the one that takes longest first.

If you do not know the place or the time of year, say what you took for it in the first line.
```

`description` says when to use it and may have 1,024 characters. The keys of this app stand below `metadata` and begin with `ai-collab-`, so other programs pass over them.

## A workflow

`library/workflows/how-will-it-land.md`

```markdown
---
name: how-will-it-land
title: How will it land?
description: Two agents read your message as the person who gets it. Another one improves it.
ask: Paste the message, and say who gets it…
example: To my flatmate. You never clean the kitchen. I am tired of it. This has to change.
min-agents: 2
---
## Read
agents: 2

Read the message as the person who gets it. In at most five lines, say what you understand, what you feel, and what you would do next. Change nothing.

## Improve
who: not Read
sees: Read

Two readers have said how the message lands with them. Improve it where it does not do what the user wants, and keep the way they sound. Give the finished message first, then one line on what you changed and why.
```

Each step begins with `## ` and its name. Below it stand up to four lines, then an empty line, then what the agent is told.

| Line | Meaning |
| --- | --- |
| `agents` | How many do it, each alone: 1 to 4, or `all` (at least three answers). Without it: 1 |
| `who` | `any`, an agent, `not Read` (somebody else than in that step), `same as Read`. Without it: `any` |
| `sees` | Names of earlier steps whose results it reads. Your message, and what stood before it in the conversation, always come along |
| `role` | Name of a role. Its text is put in front of this step |

You read the result of the last step, so it has to say that it writes the finished thing. A workflow has at most 6 steps and 12 answers, and each answer costs one question. `min-agents` is the number of agents without which it is not worth it.

## A scheduled task

`library/schedules/garden-week.md`

```markdown
---
name: garden-week
title: The week in the garden
description: Every Saturday, what to do in the garden now.
ask: What grows there, and where is it?
example: Tomatoes, two apple trees and a hedge, near Leeds
when: saturday 08:00
useful-for: 1 day
remembers: 3
tell: always
needs: [web]
---
Say what this garden needs this week.

1. Look up the weather there for the next seven days.
2. Name at most three jobs, the most urgent first, each with the reason and the best day for it.
3. Do not repeat a job from your results below unless it has to be done again.

If the user wrote something below your last result, follow it. Nobody can answer you now, so do not ask: say what you took for granted. At most 120 words.
```

| Key | Meaning |
| --- | --- |
| `when` | `daily 18:30`, `weekdays 06:50`, `saturday 08:00`, `monthly 1 09:00` (1 to 28) or `monthly last 09:00` |
| `useful-for` | How late it may still come when the Mac was asleep: `5 hours`, `2 days` |
| `remembers` | How many of its last results it reads, 0 to 5 |
| `tell` | `always`, or `news`: then it keeps quiet when there is nothing new |
| `workflow` | Name of a workflow that does the work, in place of a text. Its steps do not get the conversation; those without `sees` read the last results |

**A connection** is chosen in the settings of the task, with [a yes in advance](../README.md#in-a-scheduled-task). The file can only say that the task needs one.

## From somebody else

`npm run connections` on the Mac opens a page. Under **Skills and plugins**, enter a link that begins with `https://` or the path of a folder, for example of a project on GitHub, of one skill in it, or of a plugin for Claude Code. The page shows every text before anything is taken over. The [README](../README.md#skills-and-plugins-from-somebody-else) has the steps.

| In the project or plugin | What becomes of it |
| --- | --- |
| A folder with a `SKILL.md` | A skill. The texts beside it that it speaks of come along |
| Files in `commands/` | Skills |
| Files in `agents/` | Roles, when they say what they are for |
| Services (`.mcp.json`) | Are listed. You connect each one yourself |
| Hooks, scripts, and other programs | Are left out and never run |

- **It has more room than your own texts:** 20,000 characters with the texts beside it. It goes along with each message for which you choose it, so a long one uses more of your plan.
- **What it wants to use** counts as `helps`: the app says that it works better with web search, a folder, or a connection, and switches nothing on.
- **A skill that starts programs** cannot do that on your Mac. The page says "may not work here".
- **Its page in the library** says where it is from, which version it is, and what was left out. A newer version comes only when you press **Look for a newer one** on the Mac and take it. If you had changed the text yourself, your changes are replaced; the page says so first.

## What makes a text good

- **Say what the result looks like:** what comes first, how long, what is left out. That helps more than a long description of who the agent should be.
- **Say what to do when something is missing.** Otherwise the agent fills the gap.
- **Leave out what an agent does anyway.** "Be careful and precise" changes nothing.
- **Keep it short.** The app takes 4,000 characters, 3,000 for a step. What comes with it stays below 2,500.
- **Try it against a plain question.** Many ideas do no better than one typed line, see [what was measured](library-results.md).

For a file in `library/`, give it a name that is not on this page, and end it with `# Example` and a good answer. Add three cases to `bench/library/`: an ordinary one, one where something is missing (`missing`), and one with a trap (`trap`). Look at a neighbour for the form. Then run, with the name of yours:

```bash
npx vitest run tests/library-files.test.ts tests/bench-library.test.ts
npm run bench -- --suite library --item packing-list --dry-run
```

Without `--dry-run`, the second command plays the cases with your own accounts. The [benchmark guide](benchmark.md#the-library-suite) says how.
