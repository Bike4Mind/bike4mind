---
title: Install Desktop
description: Download and install Bike4Mind Desktop on macOS, Windows, or Linux, and keep it up to date
sidebar_position: 2
last_reviewed: 2026-12-16
tags: [desktop, install]
---

# Install Desktop

Bike4Mind Desktop is available for macOS (Apple silicon), Windows (x64 or ARM64), and Linux (x64). Every release is on the [Desktop releases page](https://github.com/Bike4Mind/desktop-releases/releases/latest). You do not need Node.js or a source checkout.

Intel Mac builds are temporarily paused.

## Install with the install command (macOS and Linux)

On macOS (Apple silicon) or Linux (x64), run this in a terminal. Rerun it at any time to update:

```bash
curl -fsSL https://github.com/Bike4Mind/desktop-releases/releases/latest/download/install.sh | sh
```

The script downloads the installer for your platform, checks it against the release's `SHA256SUMS.txt`, and installs it:

- **macOS:** it verifies the app's signature, copies `Bike4Mind.app` into `/Applications` (or `~/Applications` when `/Applications` is not writable), and opens it. If Desktop is already running, quit and reopen it to use the new version.
- **Linux:** it installs the AppImage under `~/.local/share/bike4mind`, links it as `~/.local/bin/bike4mind`, and adds Bike4Mind to your app menu. Start it from the app menu or run `bike4mind`.

The script stops with an error on an Intel Mac or any other platform.

## Install from a download

Download the file for your platform from the [releases page](https://github.com/Bike4Mind/desktop-releases/releases/latest):

| Platform | File |
| --- | --- |
| macOS (Apple silicon) | `Bike4Mind-<version>-arm64.dmg` |
| Windows (x64 and ARM64) | `Bike4Mind-<version>-setup.exe` |
| Linux (x64) | `Bike4Mind-<version>-x64.AppImage` |

`SHA256SUMS.txt` on the same page lists the checksums of the installers and update files.

### macOS

The macOS build is a beta signed with a self-signed certificate. It is not Developer ID signed or notarized, so macOS does not open a browser-downloaded copy straight away. The install command above is the recommended way to install it. If you use the `.dmg`:

1. Open the `.dmg` and drag Bike4Mind into Applications.
2. Open Bike4Mind. A copy downloaded in a browser needs your approval the first time.
3. Go to **Privacy & Security** and select **Open Anyway**.

### Windows

Run `setup.exe`. The one installer covers x64 and ARM64 PCs. It is not code signed yet, so SmartScreen shows a warning the first time it runs.

Shell commands on Windows run in Git Bash, which comes with [Git for Windows](https://git-scm.com/download/win). Install it before you run commands in Desktop.

You can open a project inside WSL from its `\\wsl.localhost\<distro>\...` or `\\wsl$\<distro>\...` path. Commands for that project then run inside the distro.

### Linux

Make the `.AppImage` executable and launch it:

```bash
chmod +x Bike4Mind-<version>-x64.AppImage
./Bike4Mind-<version>-x64.AppImage
```

AppImages need FUSE 2. On Ubuntu or Debian, install it with `sudo apt install libfuse2t64` (or `libfuse2` on older releases).

## Requirements for Code projects

Use git 2.26 or newer. Desktop's git commands that contact a remote can fail on older versions. When a Code session starts and Desktop cannot update `origin/main`, the error asks for git 2.26 or newer.

## Updates

Desktop offers each update; it never downloads or installs one without you:

1. When a new version is available, a notice with an **Update** button appears. You can also select the blue download icon above the account controls to open **About and updates** and choose **Download and update**.
2. When the download finishes, select **Restart to update** in the notice, or **Restart and install** in **About and updates**.

Desktop checks 15 seconds after launch and every 6 hours after that. Select the download icon above the account controls to check now and see the result. If the sidebar is hidden, open **Settings > About and updates** and select **Check again**.

If work is still running when you restart, such as a session that is replying, Desktop asks first. Choose **Keep working** to finish, or **Restart anyway** to interrupt that work and install now.

On macOS and Linux, rerunning the install command also updates.

If **About and updates** says "This build does not check for updates.", this copy has no update feed, as with a copy installed before in-app updates existed. On macOS, run the install command once more to get a build that offers updates. The script replaces only the app itself.

## Quitting

On macOS, closing the last window leaves Desktop running. Quit with Cmd+Q. If agents, downloads, terminals, background commands, or model servers that Desktop started are still active, Desktop asks before it quits: **Keep Running** leaves them alone, and **Quit Anyway** stops them and quits.
