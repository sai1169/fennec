<p align="center">
  <img src="apps/web/public/fennec-logo.png" alt="Fennec logo" width="84" />
</p>

<h1 align="center">Fennec</h1>

<p align="center">
  <strong>Records your meetings, writes down who said what, and types for you when you talk.</strong><br />
  Free and open source, for Mac, Android, Windows and the web.
</p>

<p align="center">
  <a href="https://fennec-beta-sync-1213.web.app/"><strong>Download Fennec</strong></a> ·
  <a href="SETUP_GUIDE.md">Setup guide</a> ·
  <a href="docs/HOW_IT_WORKS.md">How it works</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

## What it does

- **Records meetings and calls.** On a computer it hears both you and the people on the call. On a phone it records the room.
- **Writes down who said what.** You see the text while people talk. When the meeting ends, Fennec goes through the whole recording again and writes a better version.
- **Sums it up.** You get a summary with decisions and to-dos, and you can ask questions about any meeting.
- **Types when you talk.** Hold a key on your Mac, or tap the small button above your phone's keyboard, and your words appear in the app you're using. If you say "at five, no, at six", it writes six.
- **Understands mixed languages.** It is tuned for English, Hindi and Telugu, also mixed in one sentence. Hindi and Telugu can be written in English letters, in their own script, or translated. Other languages work too, but are less tested.

## Get started

1. **Download** Fennec from the [website](https://fennec-beta-sync-1213.web.app/) and install it.
2. **Get a free key** from [Google AI Studio](https://aistudio.google.com/apikey). This is what turns speech into text.
3. **Paste the key** into Fennec when it asks. You're ready to record.

The [setup guide](SETUP_GUIDE.md) goes through each step, including the warnings your computer or phone shows for apps from outside its store.

The Mac and Android apps get the most attention. Windows and the web version cover the basics.

## What it costs

Fennec is free. It uses your own Google Gemini key, and Google's free allowance is enough for many people. On days with many hours of meetings you can add more than one key.

## Your privacy

- **Recordings, transcripts and keys are kept on your device.** There is no Fennec server in between.
- **Speech is sent to Google to be turned into text**, using your own key. If you add a Groq key, some voice typing goes to Groq. With free keys, Google may use what you send to improve its products: see [Google's terms](https://ai.google.dev/gemini-api/terms).
- **An account is optional.** If you sign in, your meetings, notes and keys are also saved online, so your other devices have them. You can keep your keys out of the account under **Settings → Account**. Whoever runs the Firebase project behind the account can see what is stored in it, so use your own if that matters to you.
- **Tell people when you record them.** In many places the law requires it.

## Build it yourself

You need [Node.js 20+](https://nodejs.org). The desktop app also needs [Rust](https://rustup.rs), and the Android app needs JDK 21 and the Android SDK.

```bash
git clone https://github.com/sai1169/fennec.git
cd fennec
npm install
npm run dev:web
```

Then open http://127.0.0.1:1420.

| To do this | Run this |
|---|---|
| Check the code | `npm run typecheck` and `npm test` |
| Start the desktop app | `npm run dev:desktop` |
| Build the web app | `npm run build:web` |
| Build the Android app | `npm run build:web`, then in `apps/mobile` `npx cap sync android`, then in `apps/mobile/android` `./gradlew assembleDebug` |

A copy you build yourself has no built-in sign-in. It works without an account, or with your own free Firebase project, which the [setup guide](SETUP_GUIDE.md#use-your-own-firebase) explains.

## Help out

Found a bug or have an idea? [Open an issue](https://github.com/sai1169/fennec/issues). To change the code, start with [CONTRIBUTING.md](CONTRIBUTING.md) and [How it works](docs/HOW_IT_WORKS.md).

Built by **Ramakanth** ([LinkedIn](https://www.linkedin.com/in/ramakanthk/)). Free to use, change and share under the [MIT License](LICENSE).
