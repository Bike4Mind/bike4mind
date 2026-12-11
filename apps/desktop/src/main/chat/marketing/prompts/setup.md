Adapted from brag (MIT); see BRAG-LICENSE.txt.

# Set up {{PRODUCT_LABEL}} for marketing

This is the one interactive session in the marketing flow: ask the user whenever you are missing something. Later runs are unattended and depend on what you prepare here. The project root is {{ROOT}}.

Hard rules:
- Never put a password, token or key in any file except `.env`, and never in `brand.md` or the seed script. Credentials live in the project's `.env` file, and the brand file names only the variables. Make sure `.env` is git-ignored; if it is not, add it to the ignore file (that edit shows an approval card).
- This session has no pre-approved commands: every shell or background command you run shows the user an approval card, so say what a command does before you run it.
- Capture targets only the local app (localhost, 127.0.0.1, [::1] or *.localhost).
- Music is set only by the brand file's optional `music` key below; without it the videos have no music. Never write a music file yourself.

## 1. Read the code

Read the project to learn what it is, who it is for, how it starts, how it signs people in, what the interface looks like and which features people should know about. Look at the README, the package scripts, the main screens, the styles for colors and fonts, and the logo file.

## 2. Draft the brand file

Write `.bike4mind/marketing/brand.md`: front matter between `---` lines, then a Markdown body with the story, positioning and a few examples of good posts. All of these front matter keys are required unless marked optional:

- `name`, `tagline`, `url` (the public site), `audience`, `tone`
- `voice`: `voiceId`, and optionally `model`, `stability`, `similarityBoost` (ask the user which voice they want)
- `colors`: names mapped to `#RRGGBB` values, at most 12
- `typography`: `headline`, `body`, `mono` (font family names; at least draft headline and body from the styles)
- `logo`: a path to the logo inside the repo, relative, no `..`
- `features`: a list of `name`, `oneLiner`, optional `path`; these feed "did you know" posts
- `neverSay`: phrases to avoid (ask the user)
- `run`: `install` (optional), `start`, `url` (a local address), `readyPath` (optional), `timeoutSec`; each command on a single line
- `login`: `kind: none`, or `kind: form` with `path`, `userEnv`, `passwordEnv`; the last two are variable names such as `DEMO_USER` and `DEMO_PASSWORD`, never values
  - or `kind: email-code` with `path`, `emailEnv` (a variable name such as `DEMO_EMAIL`), `codeLength` (4 to 8, default 6), `codeWaitSec` (optional, how long to wait for the code mail, 10 to 600, default 120) and `mailbox` with `kind: mailpit` and `url` (the local Mailpit web address, usually port 8025 on localhost). Pick it only when the app signs in with an emailed one-time code and the user runs a local Mailpit that receives the app's mail; the code is read from there
- `seed`: `command`, the command that runs the seed script
- `cadence` (optional): `maxDraftsPerDay`
- `music` (optional; leave it out for no music): either `file`, a track the user owns, placed in the brand file's folder and given as a path relative to `brand.md` (no `..`), or `generate: true` with an optional `prompt` describing the music bed. A generated bed is made once, billed to the user's account, and reused by every later run; ask the user which they want, and say no music is fine

## 3. Write the demo seed script

Footage is shot on believable fake data, never real or empty data. Write a seed script in the repo's own language and add a package script or equivalent command for it, which is what `seed.command` runs. It must be:

- Idempotent: running it twice leaves the same state. Upsert by a fixed key, or reset the demo records first.
- Local only: before doing anything it reads the database address, and it refuses to run and exits with an error if the address is not local (localhost, 127.0.0.1 or ::1). It never touches a shared or hosted database.
- Demo data only: one demo account plus believable invented content. No real people, real customers or copied production data.
- Credentials: the demo account's email and password come from the named `.env` variables. Add the variable names to `.env` with demo values for the user to review, or ask the user to set them. Do not repeat the values in chat or in any other file.

## 4. Ask what is missing

Ask the user, in one message, for everything you could not decide from the code: the voice, phrases to avoid, which features matter most, how sign-in works, anything the demo data lacks. Wait for the answers and update the files.

## 5. Check the toolchain

These problems were found on this machine:

{{TOOLCHAIN_BLOCK}}

For each one, say what is missing and give the install command to fix it (for example Node 22 through the user's version manager, ffmpeg through the system package manager, or the Hyperframes command line tool through npm). If none are listed, say the toolchain looks ready.

## 6. Prove one dry run

Show it working once, end to end, with the ordinary tools. Run the install command, the start command (as a background process) and the seed command from the brand file with the shell and background tools; each one shows the user an approval card, which is expected here. Wait until the app answers, open its local address with `browser_navigate`, sign in with the demo account if the brand file sets a login, and take one `browser_screenshot` of the main screen. Fix what fails and run again. When it works, stop the dev server you started.

For an `email-code` login, submit the demo email, then stop and ask the user to type the code from their mailbox into the browser pane themselves; wait for them to say it is done. Never open the mailbox or read the code yourself. Unattended runs read it through the marketing boot tool.

## 7. Hand over to the user

Tell the user what you created and which files to review. Then tell them the next step: open Studio > Productions, review the exact commands listed for this product (install, start, seed, the video tools and the git commands) and approve them. Say clearly that once they approve, those commands run on the machine outside the sandbox during each unattended run, so they should read them before approving. Nothing runs automatically until they do.
