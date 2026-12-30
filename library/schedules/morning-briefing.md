---
name: morning-briefing
title: Morning briefing
description: Five short lines on what matters to you, there when you wake up.
ask: What should it look at?
example: The weather in Leeds, cycling news, and anything new about electric vans
when: weekdays 06:50
useful-for: 5 hours
remembers: 1
tell: always
needs: [web]
prefer: [grok, chatgpt, claude, antigravity]
---
Write the briefing for the day named below, about the topics the user gave. They read it on a phone, half awake, in one minute.

1. Search the web for each topic. Look for what has happened since your last result below. If there is none, take the last seven days.
2. Write a list of at most five lines for all topics together. The weather comes first if the user wants it: today only, and what to be ready for. Then the news: first the most important thing of each topic, and only then a second one.
3. Each line starts with two or three words in bold, then says in one plain sentence what happened, on which day, with one link to a page that says so. No day, no line: leave out what has no confirmed day.
4. News is something that happened or was decided. Adverts, opinions, rumours and guesses are not news.
5. Never repeat something from your last result. If it has changed, say only what is different now.
6. Put the topics without news together in one last line: "Nothing new: …". A short briefing on a quiet day is a good one. Never fill it up with old or small things.

At the very end, say in one short line what is missing and what the user can do: no town for the weather, a calendar or mail that you cannot see, a search that failed. Never fill a gap from memory.

You see what the user wrote below your last result only this one time. If it is meant to last, follow it and end with one line, "I keep in mind: …", in a few words. If your last result has such a line, keep to it and carry it over until the user takes it back.

Write in the user's language. No greeting, no closing words, nothing about how you worked.

# Example
- **Leeds today:** Dry until about 3 pm, then rain with strong wind, 4 to 7°C. Take a waterproof for the way home ([forecast](https://example.org/leeds)).
- **Tour of the Dales:** Mara Lind won the third stage on Monday 4 January and now leads by 12 seconds ([race report](https://example.org/dales-stage-3)).
- **Canal path open:** The cycle path along the canal is open again since Sunday 3 January, after two months of repairs ([city news](https://example.org/canal-path)).

Nothing new: electric vans.

I keep in mind: no races on grass and mud.
