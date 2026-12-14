---
title: Install Desktop
description: Download and install Bike4Mind Desktop on macOS, Windows, or Linux, and keep it up to date
sidebar_position: 2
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

macOS may ask for your login password once on the first launch so the app can read its saved sign-in.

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

Use git 2.26 or newer for projects you open in Code.

## Updates

### macOS

macOS in-app updates are enabled from Desktop 0.360.0 on. Desktop offers each update; it never downloads or installs one without you:

1. When a new version is available, a notice with an **Update** button appears. You can also open **Settings > About and updates**, which shows your version and what changed, and select **Download and update** there.
2. When the download finishes, select **Restart and install**.

Desktop checks 15 seconds after launch and every 6 hours after that; select **Check again** in **About and updates** to check now. If an agent is still working when you restart, Desktop asks first. Choose **Keep working** to finish, or **Restart anyway** to interrupt that work and install now.

If **About and updates** says "This build does not check for updates.", your copy was installed before in-app updates: run the install command once more. Your chats and settings are kept, and after that one reinstall Desktop offers updates in the app.

### Linux

Rerun the install command to update.

## Quitting

On macOS, closing the last window leaves Desktop running. Quit with Cmd+Q. If agents, downloads, terminals, background commands, or model servers that Desktop started are still active, Desktop asks before it quits: **Keep Running** leaves them alone, and **Quit Anyway** stops them and quits.
