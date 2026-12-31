# Other AIs: Ollama, LM Studio, DeepSeek, Qwen and more

AI-Collab works with Claude, Antigravity, Grok, and ChatGPT. You can link up to eight more: a free model on your own Mac, one on another computer of yours, or one of a company for which you have a key. A linked AI answers questions, sits in teams, and has a name and a colour of its own, like the four.

Nothing is linked at first, and nothing links itself. As long as you link nothing, the app works as before.

**On this page:** [The first one](#the-first-one-step-by-step) · [Where your question goes](#where-your-question-goes) · [What they can do, and what not](#what-they-can-do-and-what-not) · [Ready choices](#ready-choices) · [What nobody has tried yet](#what-nobody-has-tried-yet) · [Another computer of yours](#another-computer-of-yours) · [Money](#money) · [Change, switch off, remove](#change-switch-off-remove) · [After a backup, or on another Mac](#after-a-backup-or-on-another-mac)

---

## The first one, step by step

This takes a few minutes and needs no key.

1. **Get [Ollama](https://ollama.com/download)** and open it. Choose a model there and send it a message. Ollama then downloads the model. For the beginning Ollama itself recommends `gemma4:e2b`, about 7 GB, for a Mac with 8 GB of memory or more.
2. **Open the Terminal** (press Command and the space bar, type `Terminal`, press Return). Type these two lines, and press Return after each. The first one goes to the folder of AI-Collab. If yours is somewhere else, type `cd`, a space, and pull the folder into the window.

   ```bash
   cd ~/AI-Collab
   npm run ais
   ```

   A page opens in your browser. Leave the window of the Terminal open while you use it.
3. Press **Look for AIs on this Mac**, then **Ollama**.
4. **Which model?** Choose one, and press **Go on**. If you do not know what the rest means, leave it as it is.
5. **What do you want to call it?** Take the name that stands there or give it your own, such as "Study". Say whether the app may choose it by itself. Press **Link it**.
6. The page asks it one short question. When it answers, it is linked and switched on.
7. Press **Open AI-Collab**. If AI-Collab is not running, the page says so and what to type. Then write `@` and its name in front of your question, for example `@study What is a good name for a cat?`

The first answer after a pause takes longer, because the model has to be loaded into memory. The app says so while you wait.

**If you have none of the four,** that is enough: AI-Collab works with a linked AI alone. A team needs two. Two models of the same Ollama are two.

---

## Where your question goes

There are three places, and the app always says which one it is: in the choice of agents, before you send to a company, and below every answer.

| It answers | Who reads your question | It costs |
| :--- | :--- | :--- |
| **On this Mac** | Nobody else. It does not leave your Mac. | Nothing |
| **On another computer of yours** | Nobody else. It goes through your home network or Tailscale. | Nothing |
| **At a company** | That company. Its own rules say what it keeps, and whether it learns from it. Read them before you send anything private. | Each answer can cost money |

- **When only an AI of your own takes part in a conversation,** nothing goes anywhere else: nobody steps in for it, and no other agent writes the title. As soon as one of the four or a company joins, it reads the conversation as well.
- **The app never puts another AI in the place of one that you chose.** When it is switched off, removed, or cannot answer, the app says so and asks nobody. In a team the others go on without it, and the app says that too.
- **Hugging Face and OpenRouter pass your question on** to other companies that run the model. Which one that is can change. The app tells OpenRouter to take only companies that say they do not keep questions.
- **Ollama can also show models that run at ollama.com** and not on your computer. The app does not offer these. It also tells Ollama with each question that it must not leave the computer, and Ollama refuses it otherwise.
- **LM Studio can pass questions on to another computer of yours** ("LM Link"). AI-Collab cannot see that.
- **For a program that it does not know,** the page asks you whether it answers itself or passes questions on. Then it is treated like a company.

### Your key

- It stays in a file on your Mac that only you can read: `data/linked/`, one file for each AI. It is not in the database, not in a backup, and not in a log. Your phone never sees it.
- It is sent only to the address that stands below its field, and only over `https`. The one exception is a computer of yours in Tailscale, which protects the way itself.
- It is not encrypted. A program that runs under your name on this Mac could read it, as it can read the keys of other programs.
- To end the key itself, delete it at the company too.

---

## What they can do, and what not

| | A linked AI |
| :--- | :--- |
| Answer alone, side by side, or in a Relay | Yes |
| Teams and Work It Out | Yes, when it reads at least about 6 pages at once |
| Divide the work of a team | Yes, when it reads at least about 12 pages at once and **It may divide the work in a team** is ticked. Small models are bad at this. When nobody can, the app divides the work itself |
| Roles, skills, notes, Brief, saved teams | Yes |
| What your AIs [remember](../README.md#what-they-remember) | Yes, what is for all of them and what is only for it |
| Workflows | Yes, apart from steps that need web search, a folder, or a connection |
| Scheduled tasks | Only on your own computers. A company may cost money while nobody is looking |
| Text files and PDFs | Yes, as far as it has room |
| Pictures | When the model can look at pictures |
| Web search | **No** |
| Connections | **No** |
| A [workspace](../README.md#workspaces) | **No** |
| Read a project folder | **No.** Where you allow it to suggest changes to files, the app sends it the texts of the files it needs, as it does for ChatGPT |

**When does the app choose it by itself?** Only when none of the four can answer, and only when you allowed it with **The app may choose this AI when none of the others can answer**. It takes your own computers first. A company is asked that way only after the screen has named it. `@all` takes the four and then your own computers.

**How much it reads at once** is a number of pages, and a page is about 650 words. More needs more memory and takes longer until an answer begins. Older messages that have no room are left out, and the app says so below the answer: nothing is cut in silence. The least is about 3 pages.

**What is remembered** takes at most a tenth of that. When there is more, it gets the things only for it first and then the newest, always whole sentences, and the app says below the answer that it saw only a part of your notes. From about 14 pages on, all of it has room. For one at a company it goes there with each question, like the notes about you. In a single conversation you can switch both off with **Use what is known about me**.

**Slow computers:** the test measures how fast it reads and writes. Before you send, the app says how long a long answer takes there, when that is a minute or more. A short one is there much sooner. AIs on one computer take turns.

---

## Ready choices

What was read on 30 December 2026. Prices are in dollars for a million tokens, which is about 700,000 words, for the question and for the answer. They change, and so do the names of models. The app suggests a model only when the company still lists it.

### On your own computers

| | What you need | Its usual address on this Mac |
| :--- | :--- | :--- |
| **Ollama** | The app from [ollama.com](https://ollama.com/download), version 0.18 or newer, and a model in it | `http://127.0.0.1:11434` |
| **LM Studio** | The app from [lmstudio.ai](https://lmstudio.ai), a model in it, and its server: open **Developer** and switch on **Start server** | `http://127.0.0.1:1234/v1` |
| **llama.cpp** | `llama-server`, started in the Terminal, for example with `llama-server -m model.gguf -c 16384` | `http://127.0.0.1:9931/v1`, in older versions `8080` |

With LM Studio and llama.cpp you set how much a model reads at once in that program, when it loads the model. With Ollama you choose it on the page.

### At a company, with your own key

| | What you need | Address | Fast and Deep, with their price |
| :--- | :--- | :--- | :--- |
| **DeepSeek** | An account with credit and a [key](https://platform.deepseek.com/api_keys) | `https://api.deepseek.com` | `deepseek-flash` 0.30 / 1.20, `deepseek-v4-pro` 1.32 / 3.96. This is the price of the busy hours; at other times it is half |
| **Qwen** (Alibaba) | A key from [Qwen Cloud](https://qwencloud.com). A key works only in its own region. When Alibaba gave you another address, press **Qwen gave me another address**. A key of a coding plan does not work here, because these plans do not allow other programs | `https://maas.qwencloudapi.com/compatible-mode/v1`, or your own that ends with `.maas.aliyuncs.com` | `qwen3.8-flash` 0.15 / 0.47, `qwen4-max` 1.50 / 4.50 |
| **Hugging Face** | An [access token](https://huggingface.co/settings/tokens) with the permission **Make calls to Inference Providers**. A free account has to buy credit first | `https://router.huggingface.co/v1` | `deepseek-ai/DeepSeek-V4.1-Flash`, `zai-org/GLM-5.4`. The prices come from its list |
| **OpenRouter** | An account with credit and a [key](https://openrouter.ai/settings/keys). There you can give the key a limit of its own | `https://openrouter.ai/api/v1` | `deepseek/deepseek-v4.1-flash`, `qwen/qwen4-max`. The prices come from its list |

What these companies say about your questions, as we read it on that day. Their own pages count:

- **DeepSeek** keeps data in China. Its rules allow it to learn from what you send, and name a right to object. Whether that right counts for keys is not clear.
- **Qwen:** Alibaba says that it does not train on questions sent with a key and keeps them for up to 30 days. We did not find the rules of Qwen Cloud itself.
- **Hugging Face** says that it keeps no questions. Each company behind it has rules of its own.
- **OpenRouter** says that it keeps no text unless you allow it. The companies behind it have rules of their own.

### Another address

Everything that works "like OpenAI" can be linked with its address, on your own computers (such as vLLM or Jan) or at a company. The help page of the program or company calls that "OpenAI compatible" and shows the address, which often ends with `/v1`. The address of a single request works too: the app takes off what is too much.

Six buttons fill in the address for you: **Mistral**, **Kimi**, **Z.ai**, **Groq**, **OpenAI API**, and **Google Gemini**. The app knows nothing else about them. You choose the model from their list, or type its name, and enter the price from their page, or say that you do not know it.

The program has to be on the web with `https://`, on this Mac, or on another computer of yours. Subscriptions such as ChatGPT Plus or a coding plan cannot be linked here; you need an ordinary key.

---

## What nobody has tried yet

Be careful with everything in this list, and tell us when it works or does not.

| | How far it was tried |
| :--- | :--- |
| **Ollama** | Linked with the page and asked in the app, with version 0.40.26 and small models, on Linux. Not on a Mac, not with the window of the Ollama app, and not with a large model |
| **llama.cpp** | Linked with the page and tested with a small model, on Linux. Not on a Mac |
| **LM Studio** | Never with the real program, only with a stand-in for it. We read its words "Developer", "Start server", and "Serve on Local Network"; they can be different in your version |
| **Hugging Face, OpenRouter** | Never with a real key, so no real answer either, only with stand-ins that answer as their help pages say. Their real lists of models were read on 30 December 2026: the models that the page suggests are in them, with their prices |
| **DeepSeek, Qwen** | Never with a real key, only with stand-ins. The two addresses answer and ask for a key |
| **The six buttons under Another address** | Never. The addresses come from the pages of these companies. Whether Z.ai and Groq list their models there is not certain; if not, you type the name |
| **Another computer of yours** | The rules for it are tested. Nobody has gone from one real computer to another, neither at home nor through Tailscale |
| **Good answers from small models in a team** | Not measured. A large model of one of the four is better at almost everything |

---

## Another computer of yours

A Mac mini or a PC with a good graphics card can answer for this Mac. On the page, choose Ollama, LM Studio, or llama.cpp, and enter the address of that computer.

1. **Let this Mac in.** On that computer:
   - **Ollama:** open its settings and switch on **Expose Ollama to the network**.
   - **LM Studio:** open **Developer** and switch on **Serve on Local Network** in the settings there.
   - **llama.cpp:** start it with `--host 0.0.0.0`.
2. **Enter its address,** with the number of the program behind a colon: `mini.local:11434`, or its address in Tailscale.

**Tailscale is the better way.** It protects what you send, and an address there always means the same computer. Without it, your questions travel unprotected through your home network, and in another network the same address can belong to somebody else. So the app then asks this AI only when you choose it yourself. If this Mac never leaves your home, tick **This Mac never leaves my home network**, and the app may choose it as well.

- **Everybody in your network can ask that program too.** Ollama and LM Studio do not ask who it is.
- **Give each computer only one address.** When you link two models of it, one with `mini.local` and one with its address in Tailscale, the app takes them for two computers. It then asks both at once, and that takes longer than one after the other.
- **The computer has to be on and awake.** When it does not answer, the app says so and does not ask anybody else.

### The Mac of AI-Collab has no screen

`npm run ais` opens its page only on the Mac itself. From another computer you reach it through SSH, which has to be allowed on that Mac (**System Settings → General → Sharing → Remote Login**):

```bash
ssh -t -L 8786:127.0.0.1:8786 <name>@<your-mac>
cd ~/AI-Collab && npm run ais
```

The Terminal then shows an address. Open it in the browser of the computer in front of you. It ends when you press Ctrl+C.

---

## Money

- **The app counts what each answer costs** and shows it below the answer and on its page under **Your AIs**. It counts with the prices of the table above, with those of the list of Hugging Face or OpenRouter, or with the price that you typed. It is an estimate; the bill of the company counts.
- **Two limits stop it:** `MAX_RUN_COST_USD` (2 dollars for a question) and `MAX_DAILY_COST_USD` (10 dollars a day, everything together that costs money) in `.env`. When a limit is reached in the middle of an answer, the app stops there and keeps the text.
- **The limits can be passed by a little.** Answers that are written at the same time do not see each other's cost. When three of them begin just below the limit, each may go up to it. For a hard limit, buy only a little credit at the company, or give the key a limit there, where that is possible.
- **`0` means "no limit".** The page then says "There is no spending limit for a day".
- **When the price is not known,** the app counts a high one, 15 dollars for the question and 75 for the answer, so that the limits stop too early rather than too late. Enter the real price on the page under **Price**.
- **A long answer of a company counts while it is written,** every ten seconds. So when the Mac or the app ends without warning, at most the last seconds are missing in the sum of the day. No price stands below that answer.
- **A price of 0 stops nothing.** No limit can stop answers that cost 0. So when a service that the app does not know says 0 in its list, the page shows you the 0, and you confirm or correct it. It asks again when you change the model or the address.
- **When your credit is used up,** the app does not try again by itself. Top up your account at the company, then tap **Try again** in the app.
- The test of a company on the page asks one word and costs a few cents at most.

---

## Change, switch off, remove

- **On the Mac,** `npm run ais` shows all of them. Open one to change its model, its name, its price, or its key, to test it again, or to remove it. A new model, key, or address is kept only when the AI answered with it.
- **Another address** is possible for the same place only, for example after an update of the program. For another company or computer, link a new one. So an old answer never says the wrong place.
- **On the phone,** under **Your AIs**, each has a page with a switch. Everything else about it is changed on the Mac only.
- **In the Terminal:**

  ```bash
  npm run ais -- list          # what is linked, without asking anybody
  npm run ais -- off study     # switches one off
  npm run ais -- off all       # switches all of them off
  ```

  What it is writing at that moment stops.
- **Remove** deletes the key and the address from your Mac. Its answers stay in your conversations, with its name. Teams and scheduled tasks go on without it. A task that only it did pauses. What was remembered only for it goes too, and the page says before how many things that are. When you only switch it off, they stay.
- `npm run doctor` has a line for each. It looks whether your own computers answer and still have the model. It asks no company anything.
- **In the terminal** you can ask it too. Type `npm run build && npm link` once in the AI-Collab folder, so that the command is there. Then:

  ```bash
  ai-collab ask -a study "What is a good name for a cat?"
  ```

Problems and what to do about them are in the [troubleshooting guide](troubleshooting.md#17-other-ais).

---

## After a backup, or on another Mac

- **After `npm run db:restore` all of them are switched off,** and the app chooses none by itself. Look through them on the page and switch on what you want to use.
- **On the same Mac** the keys are still there. If you had entered a new key since the backup, the new one stays.
- **On another Mac** the keys are missing, because they are never in a copy, and the address of one there may lead to something else. The page says **Not linked on this Mac**. Press **Link it here**: the name, the teams, and the old answers then belong to it again.
