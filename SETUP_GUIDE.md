# Fennec — Setup & Usage Guide (macOS, Windows & Android)

**Fennec** is a **$0/month** personal & meeting voice recorder, lifelog, and Wispr Flow-style live dictation app for **macOS**, **Windows 10/11**, and **Android** (English, Hindi/Hinglish, and Telugu/Tenglish).

- **100% private by default:** No API keys or shared accounts are bundled in any installer. You bring your own free API keys (stored locally on your device) and optionally connect your own free Firebase project for Mac ↔ Windows ↔ Android sync.
- **Zero subscriptions:** Uses free-tier Groq (fast dictation) + free-tier Google Gemini (diarized meetings + Gemini 4 Hydrogen summaries) + optional free Firebase Spark.

---

## 1. Install Fennec

### On macOS (`Fennec-macOS.dmg`)
1. Double-click **`Fennec-macOS.dmg`** and drag **`Fennec.app`** into **Applications**.
2. **First launch (unsigned developer build):** macOS may say *"Fennec cannot be opened because the developer cannot be verified."* Either:
   - Right-click `Fennec.app` in Applications → **Open** → **Open**, **or**
   - Run once in Terminal:
     ```bash
     xattr -cr /Applications/Fennec.app
     open /Applications/Fennec.app
     ```
3. **Grant macOS Permissions** (required for dictation & call capture):
   - **Microphone:** allow when prompted.
   - **Accessibility** (*System Settings → Privacy & Security → Accessibility → toggle Fennec ON*): enables global hold-to-talk dictation (`₹ / \`` below Esc) and auto-pasting into any app.
   - **System Audio Recording** (*only when recording online meetings on Discord, Meet, Zoom, WhatsApp*): allow when prompted to capture remote voices (`Others`) with zero virtual audio drivers.

### On Windows 10 / 11 (`Fennec-Windows-Setup.exe`)
1. Double-click **`Fennec-Windows-Setup.exe`** to install Fennec for your user account (no administrator rights required).
   - If Windows SmartScreen appears on this unsigned build, click **More info → Run anyway**.
2. **Zero external audio drivers needed:** Fennec uses native Windows **WASAPI Loopback** to capture call audio (`Others` on Zoom, Teams, Discord, Google Meet, WhatsApp Desktop, Slack) directly alongside your microphone (`Me`).
3. **Permissions:** Ensure **Settings → Privacy & security → Microphone → Let desktop apps access your microphone** is ON.
4. **System Tray & Floating Orb:** Closing the main window keeps Fennec running lightly in the Windows System Tray + bottom-right floating orb so you can dictate anytime. Right-click the tray icon to open Settings or Quit.

### On Any Android Phone (`Fennec-Android.apk`)
1. Copy **`Fennec-Android.apk`** to your Android phone and tap it to install (enable **Install unknown apps** if prompted).
2. Open **Fennec** and allow **Microphone** and **Notifications** permissions (and **Nearby devices / Bluetooth** if using earbuds).
3. **Recommended for long IRL meetings (screen off):**
   - Go to **Android Settings → Apps → Fennec → Battery → Unrestricted** so Android doesn't pause the mic service after 2–3 hours with the screen locked.

---

## 2. Add Your Own Free API Keys (~2 Minutes, $0/month)

Open **Preferences** (`⌘,` on Mac, `Ctrl+,` on Windows, or tap **⚙** in the top-right on Android) → **Keys**:

1. **For Fast English Dictation — Free Groq Key:**
   - Go to [console.groq.com/keys](https://console.groq.com/keys) → Sign in → **Create API Key** (`gsk_…`).
   - Copy it and tap **Smart Paste** in Fennec (or paste into **Groq Whisper Key** → **TEST**).
2. **For Multilingual Meetings, Diarization (`Speaker 1 / 2 / Me`) & Summaries — Free Gemini Key(s):**
   - Go to [aistudio.google.com/apikey](https://aistudio.google.com/apikey) → **Create API key** (`AIza…` or `AQ.…`).
   - Tap **`+ ADD KEY`** in Fennec → paste your key → **Add to Pool**.
   - **Power-user tip (8+ hrs/day free):** Tap **`+ ADD KEY`** anytime to add multiple keys from different Google Cloud projects (or paste a whole list at once). Fennec automatically rotates across healthy keys and skips any rate-limited key.
3. Click **Save**.

---

## 3. Optional: Connect Your Own Free Firebase for Cross-Device Sync

Fennec works **100% offline & locally** without Firebase. If you want your meeting notes and transcripts synced privately across Mac, Windows, and Android:

1. Go to [console.firebase.google.com](https://console.firebase.google.com/) → **Create a project** (stay on the free **Spark** plan — no billing required).
2. Enable **Authentication** → **Sign-in method** → enable **Email/Password** (works on Mac + Windows + Android + Web) and optionally **Google**.
3. Create a **Cloud Firestore** database (Production mode).
4. *(Recommended)* In **Firestore → Rules**, paste the included `firestore.rules` file so your database is strictly owner-only (`users/{uid}/…`) and blocks any API keys from ever entering the cloud.
5. In **Project Settings → General → Your apps → Add Web App**, copy the `firebaseConfig` JSON block.
6. In **Fennec → Preferences → Sync**, paste your `firebaseConfig` JSON → click **Connect Firebase Config** → sign in with the same email & password on all your devices.

---

## 4. Simple by Default, Highly Customizable

- **Calm Workspace:** Only 4 core tabs (`Home`, `Meetings`, `Ask AI`, `Usage`) are shown by default. Power tools (`Dictionary`, `Snippets`, `Style`, `Transform`, `Scratchpad`, `Dictation Lab`) stay neatly tucked under **More Tools** and the universal **`⌘K` / `Ctrl+K` Command Palette**.
- **Make it yours (`Preferences → Customize`):**
  - Pick your **Accent color** (`Warm Gold`, `Sage`, `Terracotta`, `Steel Blue`, or `Chalk Mono`).
  - Switch **Layout density** (`Comfortable` or `Compact`).
  - **Pin tools** you use often right into the main sidebar — or hit **Reset Defaults** anytime.
  - Customize your **Dictation Trigger Key** and **Meeting Hotkey** with one click.

---

## 5. How to Use Fennec Day-to-Day

### Quick Dictation (Mac & Windows)
- **Hold** the key below `Escape` (**`` ` `` / `₹`**) → speak naturally → release to polish & auto-paste at your cursor.
- **Double-tap** the key below `Escape` → **Hands-Free Mode** (tap once or click `✓` to insert, `Esc` / `✕` to cancel).
- **Self-corrections & clean formatting work automatically:** e.g. *"Set up a meeting at 10pm… no, 9am"* → `Set up a meeting at 9am`; spoken lists (*"first…, second…, third…"*) automatically become clean numbered lists.

### Online Meetings (Mac & Windows) & IRL Meetings (Android)
- Tap **REC** (bottom center on Android, or **Start Recording** / `⌘⇧R` on Mac / `Ctrl+Shift+R` on Windows).
- On Desktop calls, Fennec captures your mic (**`Me`**) and call audio (**`Speaker 1`, `Speaker 2`…**) separately and auto-detects Discord, Google Meet, WhatsApp, Zoom, Microsoft Teams, Slack, and FaceTime.
- On Android IRL meetings, Fennec engages dual-mic stereo + far-field voice boost (adaptive AGC + noise-floor VAD) so people sitting both close and across the room are captured and diarized.
- Tap any speaker badge (`Speaker 1`) to rename them (`Me`, `Rahul`, etc.) across the entire meeting.
- When you press **Stop**, Fennec automatically generates a **Meeting Brief & Action Items** using **Gemini 4 Hydrogen**, stores the audio locally for in-app playback/download, and tracks your daily usage per model & per key in **Usage**.
