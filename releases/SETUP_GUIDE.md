# Set up Fennec

About five minutes. You need a computer or phone, and a Google account for the free key.

- [1. Install it](#1-install-it)
- [2. Add your free key](#2-add-your-free-key)
- [3. Record a meeting](#3-record-a-meeting)
- [4. Type by talking](#4-type-by-talking)
- [5. Use it on more than one device](#5-use-it-on-more-than-one-device)
- [If something doesn't work](#if-something-doesnt-work)

## 1. Install it

Get the download for your device from the [Fennec website](https://fennec-beta-sync-1213.web.app/). Fennec isn't in the app stores, so your device shows a warning the first time.

### Mac

You need a Mac with an Apple chip (M1 or newer).

1. Open `Fennec-macOS.dmg` and drag **Fennec** into **Applications**.
2. Open Fennec. macOS says it can't check the app. Click **Done**.
3. Go to **System Settings → Privacy & Security**, scroll down and click **Open Anyway**.
4. Allow what Fennec asks for:
   - **Microphone**, to hear you.
   - **Accessibility**, to type for you in other apps.
   - **System audio recording**, to hear the other people on a call. This needs macOS 14.2 or newer.

### Android

1. Open `Fennec-Android.apk` on your phone. If Android asks, allow your browser to install apps.
2. Open Fennec and allow the **microphone** and **notifications**.
3. For long meetings with the screen off, go to **Settings → Apps → Fennec → Battery** and choose **Unrestricted**. Otherwise Android may stop the recording after a while.

### Windows

1. Run `Fennec-Windows-Setup.exe`. If Windows shows a warning, click **More info → Run anyway**.
2. In **Settings → Privacy & security → Microphone**, make sure desktop apps may use the microphone.

After this, the Mac and Android apps update themselves. They never update during a recording.

## 2. Add your free key

The key lets Fennec use Google Gemini to turn speech into text.

1. Go to [aistudio.google.com/apikey](https://aistudio.google.com/apikey), sign in and click **Create API key**.
2. Copy the key.
3. Paste it into Fennec when it asks, or later under **Settings → Keys**.

Treat the key like a password and don't share it.

**If you record many hours a day:** the free allowance can run out. Under **Settings → Keys** you can add more keys, and Fennec switches between them. A free [Groq key](https://console.groq.com/keys) is optional and works as a backup.

## 3. Record a meeting

1. Click **Record meeting**. On a computer, Fennec also notices when a call starts and offers to record it.
2. Talk. The text appears as people speak.
3. Press stop. Fennec writes a summary, then goes through the whole recording again to improve the text and the speaker names.

If a speaker has the wrong name, click the name and change it. It changes in the whole meeting.

**Phone calls on Android:** choose **Record a phone call instead** and turn on speakerphone. Android doesn't let apps record the other side directly.

Tell people when you record them. In many places the law requires it.

## 4. Type by talking

### Mac

- **Hold `fn`** and talk. Let go, and the text appears at your cursor.
- **Double-tap `fn`** to talk without holding it. Press ✓ when you're done, or ✕ to cancel.

Switch voice typing on or off on the home screen. You can pick another key under **Settings → General**. On Windows it works the same way, and the same page shows which key to use.

### Android

1. Open Fennec and switch on **Voice typing in any app** on the home screen. The same switch turns it off again at once.
2. In the settings page that opens, tap **Installed apps → Fennec voice typing** and switch it on. Android warns you that Fennec can see your screen. Fennec uses this to see when the keyboard is open and which app you're in, and to type your words.
3. A small microphone button now appears whenever your keyboard is open:
   - **Tap** it and talk, then tap ✓. Tap ✕ to cancel.
   - Or **hold** it while you talk and let go.
   - **Drag** it if it's in your way.

It stays hidden on password fields.

**Google Pay, PhonePe and other payment apps** refuse to pay while an app like this may read the screen. So voice typing switches itself off when you open one. Afterwards, tap the "Voice typing is off" notification to turn it on again.

If Google Pay says "Payments blocked for safety", leave voice typing off and restart your phone. Google Pay [only unblocks after a restart](https://support.google.com/pay/india/answer/17165523). If this keeps happening, keep voice typing off.

**If the switch is grey or Android says "Restricted setting":** go to **Settings → Apps → Fennec**, tap **⋮** at the top, choose **Allow restricted settings** and try again.

### Good to know

- Correct yourself as you talk. "Meet at ten, no, nine" becomes "Meet at nine".
- Add names and special words under **Settings → General → Names and terms**, and Fennec will spell them right.
- Choose how Hindi and Telugu are written under **Settings → General**.

## 5. Use it on more than one device

Fennec works without an account. With one, your meetings, notes and keys are on all your devices.

Sign-in on the ready-made apps is by invitation for now. Anyone can use their own free Firebase project instead.

### Use your own Firebase

1. Go to [console.firebase.google.com](https://console.firebase.google.com/) and create a project. The free **Spark** plan is enough.
2. Under **Authentication → Sign-in method**, turn on **Email/Password**.
3. Under **Firestore Database**, create a database in production mode.
4. Open its **Rules** tab, replace everything there with the contents of [`firestore.rules`](../firebase/firestore.rules), and publish. This makes sure each person can only open their own data.
5. Under **Project settings → General → Your apps**, add a web app and copy its `firebaseConfig`.
6. In Fennec, go to **Settings → Account → Use my own Firebase**, paste it and sign in. Do the same on your other devices.

## If something doesn't work

| Problem | Try this |
|---|---|
| No text appears | Check your key under **Settings → Keys**. If Google is busy, Fennec keeps the recording and tries again. |
| The Mac copies the text but doesn't type it | Allow Fennec under **System Settings → Privacy & Security → Accessibility**. |
| You can't hear the others in a call recording | On a Mac, allow system audio recording. On a phone, turn on speakerphone. |
| Recording stops when the phone is locked | Set Fennec's battery use to **Unrestricted**. |
| A bank or payment app complains about accessibility | Turn **Fennec voice typing** off under **Settings → Accessibility → Installed apps**, restart the phone and try again. |
| The voice typing button is missing on Android | Check that **Fennec voice typing** is still on under **Settings → Accessibility → Installed apps**. |

Still stuck? [Open an issue](https://github.com/sai1169/fennec/issues) and say which device you have and what you see. Leave out your keys and anything private from your meetings.
