# Voice-Bot: setup on a brand-new laptop

Follow these steps in order. They work on **Windows 10/11, macOS and Ubuntu/Linux**; where a step differs, each system has its own line. Allow about **30 minutes** the first time, most of it downloads.

## What you need

| Item | What it is for | Cost |
|---|---|---|
| A laptop with **8 GB RAM** (4 GB free) and **6 GB free disk** | the local AI model needs about 2–3 GB of RAM while running | – |
| Internet | downloads, plus Deepgram during calls | – |
| A **microphone** and **headphones** | headphones stop the bot hearing itself | – |
| **Google Chrome**, Edge or Firefox (recent) | the app runs in the browser | free |
| **Node.js 22 LTS** | runs the server and builds the website | free |
| **Ollama** + the **qwen2.5:3b** model (about 2 GB) | the "brain", running on your own laptop | free, no account |
| A **Deepgram API key** | listening (speech-to-text) and speaking (text-to-speech) | free sign-up credit |

Nothing else is needed. The project's own code libraries (React, Vite, Tailwind and so on) download automatically in step 5. You do not need Python, Git or a GPU.

---

## Step 1: Install Node.js 22 (LTS)

The website build tool needs **Node 20.19 or newer**; Node 22 LTS is the safe choice.

- **Windows / macOS:** download the **LTS** installer from https://nodejs.org and run it with the default options. On Windows, keep "Add to PATH" ticked.
- **Ubuntu / Linux:**
  ```bash
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
  ```

**Close and reopen your terminal**, then check:
```bash
node -v     # should print v22.x (or at least v20.19)
npm -v      # should print a version number
```
> Windows: use **PowerShell**. If it says *npm is not recognised*, reopen PowerShell or restart the laptop. If it says *running scripts is disabled*, run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once and answer `Y`.

## Step 2: Install Ollama and download the model

- **Windows / macOS:** download and run the installer from https://ollama.com/download. Ollama then runs in the background (you will see its icon in the taskbar / menu bar).
- **Ubuntu / Linux:**
  ```bash
  curl -fsSL https://ollama.com/install.sh | sh
  ```
  If that download is cut off (`Connection reset by peer`), run it again, or use `sudo snap install ollama` instead.

Then download the model (about 2 GB) and check it is there:
```bash
ollama pull qwen2.5:3b
ollama list          # qwen2.5:3b should be listed
```
If `ollama pull` says it cannot connect, start Ollama first: open the Ollama app (Windows/macOS), or run `ollama serve` in a separate terminal and leave it open (Linux).

> Slow laptop? `ollama pull qwen2.5:1.5b` is faster (set `OLLAMA_MODEL=qwen2.5:1.5b` in step 4). 16 GB RAM? `qwen2.5:7b` gives smarter answers.

## Step 3: Get a Deepgram API key

1. Sign up at https://console.deepgram.com (free credit comes with a new account).
2. Open **API Keys** → **Create a New API Key** → give it any name → copy the key.
3. Keep it private: do not paste it into chats, screenshots or GitHub.

## Step 4: Unzip the project and add the key

1. Unzip `voice-agent.zip` somewhere easy, for example your **Documents** folder. You get a folder called `voice-agent`.
2. Open a terminal **inside that folder**:
   - **Windows:** open the folder in File Explorer, click the address bar, type `powershell`, press Enter.
   - **macOS:** right-click the folder → *New Terminal at Folder*.
   - **Ubuntu:** right-click inside the folder → *Open in Terminal*.
3. Create your settings file from the example:
   - **Windows (PowerShell):** `copy .env.example .env`
   - **macOS / Linux:** `cp .env.example .env`
4. Open `.env` in a text editor:
   - **Windows:** `notepad .env`
   - **macOS:** `open -e .env`
   - **Linux:** `nano .env` (save with Ctrl+O, Enter, exit with Ctrl+X)
5. Find the line `DEEPGRAM_API_KEY=` near the top and paste your key straight after the `=` (no spaces, no quotes). Save.

Leave the other lines as they are. The defaults are already right:
```ini
STT_PROVIDER=deepgram
LLM_PROVIDER=ollama
TTS_PROVIDER=deepgram
OLLAMA_MODEL=qwen2.5:3b
```
> Hidden files: `.env` starts with a dot, so macOS and Linux file browsers hide it (Ctrl+H on Ubuntu, Cmd+Shift+. on macOS shows it). Editing it from the terminal as above avoids the problem.

## Step 5: Install the project's libraries and build the website

In the same terminal, inside the `voice-agent` folder:
```bash
npm run setup
```
This downloads the code libraries (about 330 MB into `node_modules` folders) and builds the website. It takes 1–5 minutes. You only need to run it once, and again only if you change the website code. Warnings in yellow are normal; it is fine as long as it ends without a red `ERR!`.

## Step 6: Start it

```bash
npm start
```
Leave this terminal open; closing it stops the bot. A good start prints lines like:
```
Voice-Bot on http://localhost:3000
providers: stt=deepgram llm=ollama tts=deepgram  store=files
local model qwen2.5:3b loaded and ready
```
If instead you see `SETUP NEEDED` or `LOCAL MODEL NOT READY`, the message under it says exactly what to fix.

## Step 7: Use it

1. Put your headphones on.
2. Open **http://localhost:3000** in Chrome, Edge or Firefox. Use exactly `localhost`; the browser only allows the microphone on `localhost` or `https` pages.
3. Press **Start**, then **Start call**, and allow the microphone when the browser asks.
4. Talk. Try: "Hi, my name is Alex." → "Remember that my exam is on Friday." → "What time is it?" Then end the call, start a new one, and ask "What do you remember about me?"
5. The **Memory** tab shows what it remembers; **Latency** shows how fast each part was.

To stop: press Ctrl+C in the terminal. Next time, only steps 6 and 7 are needed (on Linux, make sure Ollama is running).

---

## If something goes wrong

| What you see | Fix |
|---|---|
| `npm: command not found` / *not recognised* | Node is not installed or the terminal was opened before installing it. Reopen the terminal (step 1). |
| `npm run setup` fails with `EBADENGINE` or a Vite error about the Node version | Your Node is too old. Install Node 22 LTS (step 1). |
| The page shows **"Almost ready: finish the setup"** | Read the dark box on the card: it names exactly what is missing (the Deepgram key, Ollama not running, or the model not downloaded). Fix it, stop the server with Ctrl+C, `npm start` again, reload the page. |
| `Ollama is not running at http://localhost:11434` | Open the Ollama app, or run `ollama serve` in another terminal. |
| `The model "qwen2.5:3b" is not downloaded yet` | `ollama pull qwen2.5:3b` |
| Error mentioning Deepgram and `401` | The key is wrong or has a space or quote around it. Fix the line in `.env` and restart. |
| `EADDRINUSE` / port 3000 already in use | Another copy is running; close it. Or start on another port: `PORT=3001 npm start` (Windows PowerShell: `$env:PORT=3001; npm start`) and open http://localhost:3001. |
| The browser never asks for the microphone / "Microphone access was denied" | Click the lock or camera icon next to the address, allow the microphone for localhost, reload. Check the system's privacy settings allow the browser to use the mic (Windows: *Settings → Privacy → Microphone*; macOS: *System Settings → Privacy & Security → Microphone*). |
| The bot keeps interrupting itself | Use headphones, or raise the sensitivity in the **Tuning** tab. |
| Replies are slow (several seconds) | The local model is working hard on your CPU. Use `qwen2.5:1.5b`, close heavy apps, or use a free Gemini key instead (below). |
| Memory tab stays empty | It fills a few seconds after each reply. If it says the update did not work, it retries after your next turn. |

## Optional: faster replies with a free cloud brain

If the laptop is slow, swap Ollama for Google Gemini (free key, any Google account):
1. Create a key at https://aistudio.google.com/apikey.
2. In `.env` set `LLM_PROVIDER=gemini` and `GEMINI_API_KEY=your_key`.
3. Restart with `npm start`. Ollama is then not needed.

## Summary checklist

- [ ] Node.js 22 LTS installed (`node -v`)
- [ ] Ollama installed and `qwen2.5:3b` pulled (`ollama list`)
- [ ] Deepgram API key created
- [ ] Project unzipped, `.env` created, `DEEPGRAM_API_KEY` filled in
- [ ] `npm run setup` finished without errors
- [ ] `npm start` running, http://localhost:3000 open, headphones on
