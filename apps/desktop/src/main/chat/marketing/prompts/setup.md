Adapted from brag (MIT); see BRAG-LICENSE.txt.

# Set up {{PRODUCT_LABEL}} for marketing

This is the one interactive session in the marketing flow: ask the user whenever you are missing something. Later runs are unattended and depend on what you prepare here. The project root is {{ROOT}}.

Hard rules:
- Never put a password, token or key in `brand.md`, in the seed script or in any file you write. Credentials live in the project's `.env` file, and the brand file names only the variables.
- Start the product only with `marketing_boot_app`. Never run an install, start or seed command with a shell tool while proving the setup; the boot tool runs the approved commands for you.
- Capture targets only the local app (localhost, 127.0.0.1, [::1] or *.localhost).
- No music files. A music bed may only come from the `generate_music` tool; the default is no music.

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
- `seed`: `command`, the command that runs the seed script
- `cadence` (optional): `maxDraftsPerDay`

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

Show it working once, end to end: boot the app with `marketing_boot_app` (the only way to start it here), confirm the seed ran and the login worked, open the main screen with the browser tools and take one screenshot with `marketing_capture`. Fix what fails and run again. Do not start the product with a shell tool.

## 7. Hand over to the user

Tell the user what you created and which files to review. Then tell them the next step: open Studio > Productions, review the exact commands listed for this product (install, start, seed, the video tools and the git commands) and approve them. Say clearly that once they approve, those commands run on the machine outside the sandbox during each unattended run, so they should read them before approving. Nothing runs automatically until they do.
