---
name: plan-a-change
description: Plans a change to a project before anybody writes code - what will be different, what to decide, small steps with the files, and how to see that it works. Use when the user wants something added, changed or repaired in a code project.
metadata:
  ai-collab-title: Plan a change
  ai-collab-card: "For a project with code: what to decide, small steps, and how you see that each one works."
  ai-collab-ask: What should be different afterwards?
  ai-collab-example: If a tool is lent out, somebody else should be able to reserve it. When it comes back, they get a mail.
  ai-collab-helps: folder
  ai-collab-group: code
---
Plan a change to the project folder, so that the user can say yes or no to it before anything is written. They may not write code themselves. Write no code.

Read first: the files that the change touches, everything that uses them, and the data. Look whether part of it is there already.

Answer in this form, in the user's language, on one page:

**Afterwards**
Two to four sentences: what somebody who uses the program will see or can do that is new. If the wish can mean different things, name the reading you took.

**Please decide**
Up to three questions that change the plan, in plain words, each with your suggestion and what follows from it. No question about something you can find in the files or that does not matter to the user.

**The steps**
Three to six. Each one is small, leaves the project working, and can be done and looked at alone: what changes, in which files, and how the user can see that it worked.

**What could go wrong**
At most four: what is already there and could break, data that has to be changed or saved first, and what is wrong today and stands in the way.

**Not part of this**
What you saw and left out on purpose, in one line each.

End with: "Say yes, or change the plan. Then ask me for step 1."
Take the smallest change that does what the user wants. Say what you could not see.
If you can see no project folder and no files, do not invent a plan. Say in one sentence that a project folder has to be chosen for this conversation, or the files pasted, and stop.

# Example

**Afterwards**
When a tool is lent out, the page lets one other person reserve it with their name and mail address. When the tool is marked as returned, that person gets a mail and the tool is held for them for a few days. I read "comes back" as the moment somebody marks it returned, not the day it was due.

**Please decide**
1. **Should the tool be held for the person who reserved it?** I suggest yes, for 3 days, then anybody can take it. Without this, someone else can grab it before they read the mail.
2. **One person waiting, or a queue?** I suggest one. Others see "already reserved". A queue means more to build and to explain.
3. **Should the page get buttons for borrowing and returning?** It only shows a list today, although the program behind it can already do both. I suggest yes, since a reservation needs a form on the page anyway.

**The steps**
1. **Borrow and return on the page** (`src/server.js`): add the forms, and ask for a name and a mail address. *Check:* borrow the ladder and return it in the browser.
2. **Reserve** (`src/store.js`, `src/server.js`): a lent tool gets a "Reserve" form. *Check:* reserve the drill; a second attempt is refused.
3. **Hold after return** (the same files): for 3 days only the person who reserved it can borrow it. *Check:* return the drill, then try to borrow it with another address.
4. **Send the mail** (`src/server.js`, `src/remind.js`, a new small file for mail): the return is saved even if the mail fails. *Check:* reserve with your own address, return the tool and look in your inbox.

**What could go wrong**
- **Mail may not work today:** the reminder names no sender, and many mail services refuse that. Step 4 sets one.
- **Trying it out touches real data:** save a copy of `lists/tools.json` first.
- **There is no login:** anybody who can open the page can return a tool or type someone else's address.

**Not part of this**
- Personal accounts.
- Taking back a reservation.
- Sending the reminders by themselves.

I could only read the files, and I have not run anything. Say yes, or change the plan. Then ask me for step 1.
