# Device-only verification

Everything below needs a physical iPhone, a signed build, or a deployed backend, so none of it runs in the simulator or in
CI. Work through it before the first TestFlight build and again before each release. Mark each item with the build and date.

## Personal device with a free Apple ID

A free personal team signs none of Push, Associated Domains, App Groups or Keychain Sharing, and its bundle ids must be
unique. Set that up once in a gitignored file; no tracked file changes, so `git pull` never conflicts with it:

```bash
cp Config/Local.xcconfig.example Config/Local.xcconfig
```

In `Config/Local.xcconfig`, set `DEVELOPMENT_TEAM` (your personal team id) and `B4M_APP_BUNDLE_ID` (a unique id; the
widgets and share extension ids derive from it), and leave the three `*_ENTITLEMENTS` lines pointing at
`Config/Entitlements/*.personal.entitlements` (empty variants). Then run `make device` with the phone plugged in (or build and run the `Bike4Mind` scheme from Xcode).

What to expect: the app keeps its refresh token in an app-private keychain item, the share extension reports it is signed out,
widgets show placeholders, and universal links and push do not work. Production sign-in needs the signed Associated Domains
capability, so point a personal build at a non-production server (see the README "Sign-in callback" table). With no
`Local.xcconfig` the defaults are the team/CI values, unchanged.

## Prerequisites (Apple Developer portal and backend)

- [ ] Apple Developer team id configured (`IOS_TEAM_ID` / `DEVELOPMENT_TEAM`) on a paid team, automatic signing on for the app and both extensions.
- [ ] App IDs for `com.bike4mind.app`, the Share extension and the Widgets extension with these capabilities: Push
      Notifications, Associated Domains, App Groups (`group.com.bike4mind.app`), Keychain Sharing
      (`$(AppIdentifierPrefix)com.bike4mind.shared`). The App Group and the keychain group must be enabled on **all three**
      bundle ids, or the extension cannot reach the session.
- [ ] `apple-app-site-association` published at `https://app.bike4mind.com/.well-known/apple-app-site-association` listing
      `/sessions/*` and `/notebooks/*` under `applinks`, and the app id under `webcredentials.apps` (the entitlement declares
      both `applinks:` and `webcredentials:app.bike4mind.com`). The backend serves it; set the **iOS App Team ID**
      admin setting (`iosAppTeamId`, under API Clients) in production, then check
      `curl -i https://app.bike4mind.com/.well-known/apple-app-site-association` lists `<TEAMID>.com.bike4mind.app`.
- [ ] APNs auth key uploaded to the backend; Live Activity push (`liveactivity` push type) enabled for it.
- [ ] The `b4m-ios-app` OAuth client lists only `https://app.bike4mind.com/ios/auth-callback`, and production has no
      `b4m-ios-app-dev` client (see the README "Sign-in callback" table).
- [ ] Backend deployed with the iOS OAuth client, push-token routes, Live Activity token kind, agent-run route and the
      account-deletion routes (see Account deletion below).

## Push notifications (real APNs)

- [ ] Sign in; the device token registers (`POST /api/v1/push-tokens`, `kind: device`, `environment: sandbox` on a debug build,
      `production` on TestFlight).
- [ ] First launch: provisional authorization, no system alert. Opening the first conversation shows the one system prompt.
- [ ] A push for a finished quest arrives with the app backgrounded, killed and in the foreground (foreground policy: no banner
      for the screen you are already looking at).
- [ ] Tapping the notification opens `/sessions/{id}` directly, including from a cold start (route queued until the shell is up),
      and Back from that notebook lands on the Chat home.
- [ ] Notification category toggles and the Settings master toggle (denied state opens iOS Settings).
- [ ] Sign-out unregisters the token (server no longer pushes to the device).

## Live Activities and agent runs

- [ ] Start a chat turn: a Live Activity appears with real `pushType: .token`; the token is POSTed
      (`kind: liveActivity`, with activity id and quest id) before the first server frame.
- [ ] Server frames update the activity and end it; Lock Screen and Dynamic Island (compact, expanded, minimal) render correctly.
- [ ] Stale dimming after the activity goes stale; the approval-needed state shows the urgent treatment.
- [ ] Settings > Live Activities set to off: the app starts none and does not crash.
- [ ] Five-activity cap: a sixth quest does not start a sixth activity and the oldest is handled as designed.
- [ ] Sign-out ends every activity and unregisters their tokens, including with the device offline (activities still end locally).
- [ ] Relaunch adopts activities that were running when the app was killed.
- [ ] Agent run against staging: the composer toggle sends `202`, the app polls, a second run while one is in flight gets `409`
      (in-flight cap) with a readable message, and a user without the admin `EnableAgentMode` setting does not see the toggle.

## Sign-in against staging (simulator)

Off production, a DEBUG build signs in as the `b4m-ios-app-dev` client through the `com.bike4mind.app://` scheme, so this
runs on an unsigned simulator build. Needs the staging deploy to have seeded that client.

- [ ] On the welcome screen tap **Server** and pick staging, then **Sign in with Bike4Mind**: the system "wants to use ... to
      Sign In" prompt appears and the staging login page opens in the sheet (no instant "cancelled").
- [ ] Sign in with a staging test account: the sheet closes on its own and the app lands on the start-of-chat home.
- [ ] Real data loads: the drawer lists the account's notebooks, Settings shows its name, email and credit balance.
- [ ] Close the sheet with its X instead: the app stays on the welcome screen with no error banner.

## Universal links

- [ ] With associated domains and real signing, `https://app.bike4mind.com/sessions/{id}` and `/notebooks/{id}` open the app from
      Notes, Messages and Safari. (Unsigned simulator builds open Safari instead; that is expected there.)
- [ ] A link while signed out waits for sign-in and then opens the right screen.
- [ ] Open an unhandled `https://app.bike4mind.com/<unknown path>` link on the device: it must open in Safari and not bounce back
      into the app in a loop (universal-link re-entry check).
- [ ] On device, tap a `.web` route and the Lakes "Open on the Web" button for an `app.bike4mind.com` page: both must open in the
      in-app Safari sheet and must not reopen the app.

## Share extension and capture

- [ ] Share a link, text, an image, a PDF and a file from Safari, Photos and Files: the composer lists them, destination memory
      persists, and the upload completes.
- [ ] The extension reads the app's session through the shared keychain group; signed out in the app shows "signed out" in the extension.
- [ ] Background upload survives killing the host app and the extension; the app relaunches for background URLSession events and
      finishes attach.
- [ ] **Simultaneous refresh-token rotation:** refresh tokens are single-use and rotate. With an expired access token, trigger a
      refresh in the app and the extension at the same moment (start a share while the app is foregrounded, repeat many times).
      Neither process ends the session, and both continue with the current token.
- [ ] Share a 48MP or other very large HEIC from Photos: the extension stays under its memory limit and completes (OOM regression check).
- [ ] Camera, microphone and photo-library permission prompts show the usage strings and denial is handled with a clear message.
- [ ] Voice note records, transcribes and drops text into the composer.

### Document scanner and point-and-ask

Both entry points are in Capture on Chat home and the notebook list. Scans use the system VisionKit scanner and enter the
existing destination picker/upload queue as one PDF. Point and Ask opens the camera, then the same composer with a photo
preview and the question field focused. The last destination is preserved, including a lake; choose a notebook to ask in chat.
No message is sent until Send is tapped. Android scanner parity is not part of this iOS implementation.

Automated simulator coverage checks three-page PDF order and dimensions, PDF classification, empty/invalid scan rejection,
PDF queue persistence and resume after relaunch, and image/question submission with an offline remembered destination.
This does not validate physical camera capture, edge detection, cropping, legibility, keyboard presentation after the real
camera dismisses, or the time needed to capture and ask. The scanner is disabled on unsupported devices; the simulator has
no physical camera and is not evidence for those checks.

- [ ] On a signed physical iPhone build, Capture > Scan Document: scan three pages (include portrait and landscape), adjust
      corners/reorder/retake in the system UI, then save. The composer lists exactly one PDF; send it to a notebook and check
      all pages arrive in order, cropped and legible. Repeat with a lake destination.
- [ ] Cancel the scanner or camera: no composer or queued item appears. Deny camera permission, then allow it in Settings and retry.
- [ ] From cold signed-in launch, Capture > Point and Ask > take photo: one composer shows the captured image, remembered
      destination and focused question field with keyboard. Type and send; a notebook receives image and question together.
      Record whether this takes under approximately ten seconds of user effort. Repeat with large Dynamic Type and VoiceOver.
- [ ] Remember a notebook, enable airplane mode, scan and send; repeat Point and Ask with a question. Both appear queued in
      uploads. Kill and relaunch, restore connectivity, and confirm exactly one PDF and one image/question arrive, with no
      duplicate jobs. Confirm the destination remains selected on the next capture.

Physical-device checks above were not run during the 2026-11-16 implementation; simulator build/unit results do not replace them.

## Hands-free voice conversation

Voice chat is a full-screen mode opened from the composer (waveform button), the drawer (Voice chat) and any notebook. It
listens with on-device speech recognition, sends each utterance as a normal chat turn, speaks the reply sentence by sentence
with the system voice, and listens again. Speech recognition and the speech engine are limited in the Simulator, so everything
below the line needs a signed build on a real iPhone.

What v1 supports: multi-turn conversation; barge-in by talking over the reply (two or more words) or tapping the orb or Stop;
mute; pause on calls and when the audio device disconnects, with a Resume button; speaker by default, AirPods and other
Bluetooth headsets; ducking other audio while the mode is open and restoring it after; background audio (the `audio`
background mode) so the conversation continues with the screen locked. The credits used per turn show on screen and are never
spoken. Out of scope for v1: server-side voices, an Action Button or Control Center entry, wake-free start.

Simulator (fixture run, `B4M_UI_FIXTURES=1`, scripted utterance, no microphone):

- [ ] The waveform button on Chat home and in a notebook, and the Voice chat drawer row, each open the screen.
- [ ] The orb cycles Listening, Sending, Thinking, Speaking and back; Done closes it; a new conversation lands in its notebook.
- [ ] Against a real server (Debug > Server switcher, signed in), launch a Debug build with `B4M_VOICE_SCRIPTED_SPEECH=1`: the
  scripted utterance goes through the real send and the streamed reply is spoken.

Device only:

- [ ] First start shows the speech recognition and then the microphone prompts; denying either shows the Open Settings message.
- [ ] Ask a question without touching the screen, hear the whole reply, follow up twice; the transcript shows normal turns.
- [ ] Talk over a long reply: speech stops within about a second and your new question is the next turn. On the loudspeaker
      with no headset, confirm the reply does not interrupt itself (echo); if it does, note the model and volume.
- [ ] AirPods: start, lock the phone and put it in a pocket, hold a three-turn exchange. Take one AirPod out mid-reply: playback
      pauses (it must not jump to the speaker) and Resume continues.
- [ ] Receive a phone call mid-reply: the mode pauses and resumes when the call ends.
- [ ] Music playing before start is ducked while listening and speaking and comes back after Done.
- [ ] Background the app and lock the screen mid-conversation: listening and speaking continue; the orange microphone indicator
      stays on and clears after Done.
- [ ] VoiceOver: the state label, Stop, microphone and Done are reachable; paused and failed states are announced.
- [ ] Airplane mode: a send fails with a spoken message and listening resumes.
- [ ] Credits line shows after a reply and is not read aloud.

## Realtime voice test (debug builds only)

Settings > Developer > Realtime voice test makes a realtime call through the ElevenLabs Swift SDK, to learn how the SDK
behaves before voice mode moves to it. It needs a server with the realtime voice setting on, and it uses credits. Copy log
gives a timestamped record of each call; it holds timings and text lengths, never what was said. Calls reuse one
notebook, and a call left open by a crash is ended when the screen next opens.

The audio session belongs to LiveKit during a call (`.playAndRecord`, `.videoChat`, speaker preferred, HFP and A2DP
allowed). It does not mix with other apps, so music stops instead of ducking. WebRTC pauses its audio engine on an
interruption and tries once to restart it when the interruption ends, whether or not iOS suggests resuming; it does not
recover from a media services reset.

Nothing below can be checked in the simulator:

- [ ] First call: the microphone prompt, and whether a Local Network prompt appears. If it does, repeat on a fresh install
      with Relay only on.
- [ ] Ten short questions on Wi-Fi: median delay, compared with the current voice mode and web on the same questions.
- [ ] Speaker, then AirPods: start with each, and switch both ways mid-call. The route row and the log follow.
- [ ] Incoming phone call (decline one, answer one), Siri, locked screen for a minute, app in the background for a minute.
      The log shows the interruption, whether microphone audio came back, and whether activity reports kept going.
- [ ] Talk over a long answer: it stops. Then stay silent through a long answer on the loudspeaker at full volume: no
      "agent interrupted" line appears.
- [ ] Wi-Fi to cellular mid-call: the conversation continues, or the end reason says why not.
- [ ] Leave a call running: it ends at 5 minutes with "Time limit reached", and the next call starts.
- [ ] Force-quit during a call, reopen the screen: the log says the leftover call was ended.

## Studio gallery, AirPlay and Siri

- [ ] Video and audio play from the Studio gallery; AirPlay routes; Picture in Picture works; presigned URL expiry recovers on its own.
- [ ] Siri phrases for Ask, Start quest and Capture note are recognized; the actions appear in Shortcuts and Spotlight and only
      open the composer with a draft (never send): Ask and Capture note on the Chat home, Start quest in the chosen notebook.
- [ ] Widgets: Credits (small), Latest generation (small, medium) and Running agents (small, medium) in the gallery,
      placeholder and signed-out appearance, dark mode, and a tap landing on the right screen (Credits opens Settings,
      with Back to the home screen).
- [ ] Lock-screen accessory widgets render and refresh: Credits (circular, rectangular, inline) and Running agents (rectangular, inline).

## Account deletion (App Store 5.1.1(v))

Against a backend that has the deletion routes deployed:

- [ ] Settings > Delete Account: the button stays disabled until `DELETE` is typed; success signs the app out immediately, clears the
      keychain, ends activities and shows the "scheduled for deletion" note on sign-in.
- [ ] Tapping "Delete my account" prompts "Confirm it's you" (password; an emailed code via "Send code"; authenticator code for
      MFA accounts; a segmented picker when several apply). A correct proof dismisses the sheet and the deletion completes on its own.
      A wrong password or code shows the error and attempts remaining. The proof is good for 5 minutes. Repeated wrong passwords revoke the
      session and the app drops to the signed-out screen. A passkey-only account sees the "use the web" note.
- [ ] An account that owns an organization gets the 409 list of organization names; the session stays signed in.
- [ ] An impersonating admin session gets the "not available for this session" message.
- [ ] **Pending account sign-in:** sign in again with the account inside the 30 days. The token exchange and refresh
      succeed, most routes answer 403 `{accountDeletionPending}`, and the app routes to the restore screen.
- [ ] Restore returns the app to the normal shell; canceled subscriptions are not reinstated (the screen says so).
- [ ] Sign out from the restore screen works.
- [ ] After the deletion request the server revoked the session: confirm the best-effort push unregister and Live Activity token calls
      fail quietly and the user is never shown a "session ended" error instead of the deletion note.

## Client version gate

- [ ] Against staging, set the admin `minimumClientVersions` for client `b4m-ios` above the installed build: confirm the app shows
      the update-required screen without signing out, then lower the minimum and confirm "Try again" (or a foreground) clears it.

## TestFlight smoke list

Run on the first TestFlight build and every release candidate:

- [ ] Install, launch, welcome screens, sign in (PKCE over the https universal link; Sign in with Apple once the server side is deployed).
- [ ] Chat: send, stream, reply settles, credits update.
- [ ] Navigation: the app opens on the start-of-chat home with no tab bar. The top-left menu button opens the drawer, and so
      does a drag from the left edge (it follows the finger); a scrim tap or a leftward swipe closes it, and the keyboard
      drops when it opens. New chat closes the drawer and focuses the composer. Studio pushes the gallery, and opening a
      Studio item shows no bar; Back returns step by step to home. Recent notebooks (up to five) push that notebook, All
      notebooks pushes the full list, and the account footer (name and email) pushes Settings, as does the top-right
      avatar. Sending from home pushes the new notebook; Back lands on home with the draft cleared and the greeting back,
      also with the keyboard up. Check light and dark, and a large text size.
- [ ] Push: register, receive, tap through.
- [ ] Share: share a link and an image from another app.
- [ ] Live Activity: start, update, end.
- [ ] Live Activity approval: an agent run that needs approval shows Approve and Deny on the lock screen; Approve asks to unlock first, Deny does not, and each posts the result as a notification.
- [ ] Decisions widget (lock screen): after opening the app it shows the same number of decisions as the latest brief's "What needs you" (excluding answered approvals) plus open approvals; a tap opens the latest brief.
- [ ] App Lock (Face ID), sign out, sign in again.
- [ ] Dynamic Type at the largest accessibility size on the Chat home, Notebooks, chat and Settings; VoiceOver through sign-in, a chat turn and Settings.
- [ ] Home-screen icon, launch screen, sign-in header and the Chat home greeting mark show the official brand mark.

## Things worth watching that are not in a feature list

- The Lakes tab is a placeholder that points at the web; decide whether to ship it or hide it before App Review.
- Terms and Privacy links in Settings point at `bike4mind.com/terms-of-service` and `/privacy`; confirm they resolve.
- The privacy manifests and the App Store Connect answers in the README must match what the build actually does.
