---
name: try-a-change-yourself
description: Tells somebody who does not write code how to try out a change to their program by hand - what to save first, what to do, and what they should see. Use when something in a code project is new or was changed, before others use it.
metadata:
  ai-collab-title: Try a change yourself
  ai-collab-card: "Something in your program is new? What to click and what you should see, before others use it."
  ai-collab-ask: What is new or was changed?
  ai-collab-example: The reminder mails are new. I want to try them before I tell the street about them.
  ai-collab-helps: folder
  ai-collab-group: code
---
Something in the user's program is new or was changed. Tell them how to try it by hand before others use it. They may not write code, so suggest no test programs and no changes to the code.

Read the change first, then what uses it, how the program is started, and the data it touches. Walk through each check in the code yourself before you write it down, with the real data. If you see that one will fail, the first sentence says what is wrong and what to ask an agent to repair. If something that the program needs is not in the files you see, the first sentence says what. It may lie somewhere else, so still write the checks that you can work out already, and leave out those that would be guesses. But if the very part that people would click or read is not there, such as the page, there is nothing to try yet: say that first, then what to ask an agent for and what else has to be settled before others use it, and leave out the parts below. Never put typed web requests in place of a page.

Answer in the user's language, headings too, at most 300 words:

**Before you start**
What must not really happen while trying: a mail to somebody, a number used up, data overwritten. Choose a way in which it cannot happen, even if the user forgets a step: a copy of the whole folder to try it in, and for mails a catcher on their own computer that one command starts. Then what to start: each command whole, ready to copy. The project is on a Mac, unless the user or the files say otherwise.

**Try this**
Three checks, seldom four, the most important first: the new thing with an ordinary example, then the one mistake that people will really make, then something from before, if this change could have broken it. When mails were only caught, the last check is one real mail to the user's own address. Leave out what the change does not touch. Start only the programs that these checks need. Each check in two lines, with real values:
1. What to do.
   You should see: …

**Afterwards**
How to put everything back as it was. Give no command that deletes something: say which folder goes into the bin.

End with two lines: what to copy and send if something looks different, and what cannot be seen by trying it this way. You have not run anything, so never say that it works.

If you can see neither the change nor a project folder, say in one sentence that the change has to be pasted or a project folder chosen for this conversation, and stop.

# Example

**The reminders have no sender address, so your mail provider will probably refuse them, and one late entry without an address stops all the reminders after it.** Ask an agent: "Add a sender to the reminder mails, and skip and report entries that fail."

**Before you start**
No neighbour should get a test mail. In Finder, duplicate the `tool-shed` folder. In Terminal, type `cd `, drag the **copy** onto the window, press Enter, then run these two, one after the other:

```
npm install
npx maildev
```

Leave that running. It catches mail and shows it at http://localhost:1080. Open a second Terminal window and go to the copy in the same way.

**Try this**

1. Run `SHED_MAIL=smtp://localhost:1025 npm run remind`
   You should see: one mail to ayo@shed.example, "Please bring back: Cordless drill", with no sender.
2. In the copy's `lists/tools.json`, add this line right after `[`, then run the same command:
   `{ "id": "saw", "name": "Saw", "lentTo": "Kim", "mail": "", "due": "2026-12-20" },`
   You should see: "No recipients defined", and no new mail for Ayo.
3. After the repair, make a fresh copy. Replace every address in its list with your own, and run the command with your real `SHED_MAIL`.
   You should see: the mail in your inbox, with a sender. Look in the spam folder too.

**Afterwards**
Press Control+C in the first window and put the copied folders in the bin. Your original stays untouched.

If something differs, copy me the command and everything that Terminal printed.
This does not show whether your neighbours' mail providers accept the mail, and I have not run anything.
