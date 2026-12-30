# What the library was measured against, 30 December 2026

Each role, skill, workflow and scheduled task that comes with the app was tried against the line that a person would type instead. This page says how often it was better.

## Read this first

- **Only Claude models were tried.** Nothing here says how ChatGPT, Antigravity or Grok do with these texts, and no workflow was played with agents of different makers.
- **The sample is small:** two to four cases for each item. A single case more could change a line of the tables.
- **The library was not yet in the app.** A script put together what the app would send and asked the Claude program. The [suite that plays the cases in the app](benchmark.md#the-library-suite) is newer and has not been run with real models yet.
- Some texts were changed a little after their cases were played, and in a few cases what counts as right was corrected after an answer had been read.

## How it was measured

Each item has three or four cases with invented people: ordinary ones, one where something is missing, and one with a trap. The plain line was written down before the first answer.

1. Claude Sonnet answered with the item and with the plain line. In workflows, Haiku and Opus did some of the steps.
2. Code checked what can be checked, such as numbers, last days and invented quotations.
3. Claude Opus compared the two answers without knowing which was which, once in each order. When the order changed the verdict, it is a tie. Practice partner and Watch a topic were compared by reading only, and not blind.

## What comes with the app

Won, tied and lost cases against the plain line:

| Role | Won | Tied | Lost | |
| --- | --- | --- | --- | --- |
| Editor | 2 | 1 | 0 | Keeps the voice, and names a wrong sum in place of changing it |
| Troubleshooter | 1 | 2 | 0 | One check at a time in place of a long list |
| Practice partner | 1 | 2 | 0 | Not blind |
| Sounding board | 1 | 1 | 0 | The third case was not played |
| Critic | 2 | 1 | 0 | Both wins are slight |
| Patient teacher | 2 | 0 | 1 | Lost where more terms should have been explained |
| Code reviewer | 3 | 0 | 0 | |
| Bug hunter | 3 | 0 | 0 | |

| Skill | Won | Tied | Lost | |
| --- | --- | --- | --- | --- |
| Read before you sign | 3 | 0 | 0 | All wins are slight. It adds a message to send before signing |
| Complaint with a deadline | 2 | 1 | 0 | A letter that can be sent, where the plain one has gaps |
| Explain this project | 3 | 0 | 0 | |
| Plan a change | 3 | 0 | 0 | |
| Try a change yourself | 2 | 1 | 0 | Its text was changed between the cases |

| Workflow | Won | Tied | Lost | |
| --- | --- | --- | --- | --- |
| Write, check, finish | 1 | 2 | 0 | Worth its questions only when there are many rules |
| Three drafts, one text | 2 | 0 | 1 | The weakest one. Against a single answer of Opus it won one case and lost one |
| Fresh ideas | 3 | 0 | 0 | After a rewrite only its last step was played again. It also won against a single answer of Opus |

| Scheduled task | Won | Tied | Lost | |
| --- | --- | --- | --- | --- |
| Morning briefing | 2 | 1 | 0 | One case was not compared |
| Dinner plan for the week | 2 | 1 | 0 | |
| Learn a little | 1 | 2 | 0 | One case was not compared |
| Watch a topic | 1 | 3 | 0 | Not blind |
| What is new in my software | 3 | 0 | 0 | |
| Weekly look at a project | 3 | 0 | 0 | The files stood in the question. It was not tried with a real folder |

Six of them won only one case. They stayed because they lost none.

## What was left out

These were written or planned as well. For everyday wishes, such as a reply or a summary, a plain question did as well or better.

| Left out | Won | Tied | Lost | Why |
| --- | --- | --- | --- | --- |
| Interpreter | 0 | 2 | 1 | The plain line translates both ways as well |
| Planner | 0 | 1 | 1 | The plain plan covered all twelve chapters, this one not even four |
| Doctor's visit helper | 2 | 0 | 0 | Both wins slight. The plain preparation is about as good |
| Quiz me | 1 | 0 | 2 | A coin toss |
| Answer this message | 0 | 3 | 0 | Typing the wish is just as good |
| What does this letter want? | 0 | 2 | 1 | The plain question finds the last day too, in fewer words |
| Notes to tasks | 1 | 0 | 2 | The plain list is right and shorter |
| Long text on one page | 0 | 0 | 1 | Left out points that the reader needs |
| Two readers | 0 | 3 | 0 | One reader finds nearly everything already |
| Everyone guesses | 0 | 0 | 3 | A report about numbers in place of a plan |
| For and against | 0 | 0 | 1 | Last of three |
| Dates and deadlines | 0 | 2 | 1 | A calendar does this more safely |
| Week ahead | 0 | 1 | 2 | The plain line gave the more useful week |

Seven more were dropped before they were played, because the plain answers to their cases were good already: Compare offers, Notes for a release, What could go wrong, Two reviewers, Is this true?, Worked out twice, and A quiz that works.
