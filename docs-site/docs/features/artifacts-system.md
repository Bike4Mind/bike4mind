---
title: Artifacts
description: Create and manage interactive content like React components, diagrams, and code with version history
sidebar_position: 9
last_reviewed: 2026-12-16
tags: [artifacts, code, components, creative, beta]
---

# Artifacts

*(Beta feature - turn it on in [Profile > Settings > General > Beta Features](./profile-settings.md#beta-features))*

> **Availability:** An administrator can turn this feature off. If the toggle is disabled with the note "Disabled by administrator", ask your administrator to enable it.

Artifacts are interactive pieces of content that AI can generate during your conversations. They go beyond simple code blocks to provide live previews, version history, and publishing as a live link.

## How to Enable

1. Click your profile card at the bottom of the sidebar and choose **Profile**
2. Go to the **Settings** tab
3. In **General**, under **Beta Features**, turn **Artifacts** on

Once enabled, artifacts render inline in your notebook conversations whenever the AI generates interactive content. Ask the AI to create a React component, diagram, or HTML page and the artifact appears in the conversation.

---

## Artifact Types

### React Components

Live, interactive React components. The live preview needs the React viewer to be enabled by an administrator. If it is not, you see "React Viewer Disabled" and can still read the source in the **Code** tab.

### HTML Pages

Complete HTML documents, including embedded JavaScript.

HTML previews load images and media only from the app and its configured file CDN.
Use embedded data URLs for other assets. Stylesheets and fonts use an explicit CDN
allowlist. If an asset is missing, check its source and the browser's CSP error.

Markdown images in assistant replies and in your own prompts display a **Load image**
button with the destination host. You choose whether to fetch each image; the preview appears after
you click the button.

### SVG Graphics

Vector graphics shown directly in the conversation. Use the save button on the card to download the markup as an SVG file.

### Mermaid Diagrams

Diagrams written as Mermaid text, such as flowcharts, sequence diagrams, entity relationship diagrams and Gantt charts. Use the card's copy and save buttons to get the Mermaid source.

### Charts

Interactive charts built with the Recharts library.

### Code Snippets

Syntax-highlighted code in the language the AI specifies, or TypeScript when it specifies none.

### Python

Python artifacts have their own viewer.

### Other types

Some tools produce their own artifact types, such as **Financial Model** artifacts from [Lattice](./lattice.md) and **Blog Draft** artifacts.

---

## Creating Artifacts

AI creates artifacts when you ask for them in a conversation:
- "Create a React component that..."
- "Draw a flowchart showing..."
- "Build an HTML page with..."

The artifact appears as a card in the conversation. The card has a copy button, a save button, **Open in full viewer** and **Share**. Which buttons you see depends on the artifact type.

---

## Working with Artifacts

### Viewing Artifacts

Open an artifact in the full viewer from its card. For React, HTML and Mermaid artifacts, the viewer has **Preview** and **Code** tabs for the rendered output and the source.

### Editing Artifacts

React and Python artifacts can be edited in the viewer:

1. Click **Enable Edit Mode** and confirm the warning
2. Change the code
3. Click **Save** (**Save to Database** for an artifact that is not saved yet) to save the change as a new version

While in edit mode, **Lock** leaves edit mode and **Revert** discards your unsaved changes.

### Version History

Each save creates a new version. In the React and Python viewers, and on an artifact's own page opened from the Artifacts library, the **Version** dropdown lists the versions, newest first, and marks the latest one **Latest**. Pick a version to view it.

---

## Artifacts Library

Click **Artifacts** in the sidebar to open the library. It lists the artifacts you saved from notebooks, projects and the API, whether or not they are published. The sidebar also has a separate **Live Artifacts** item for published pages.

### Finding Artifacts

- **Search**: Search titles and descriptions
- **Status**: **All**, **Live** or **Not published**, plus **Organization** when your organization shares artifacts
- **Access**: When you have live artifacts, narrow by **Passphrase**, **Public**, **Team** or **Private**
- **Type**: **HTML**, **React**, **Diagram**, **Chart** or **Code**
- **Sort**: **Last updated**, **Newest**, **Title A-Z** or **Type**
- **View**: List or grid

---

## Sharing Artifacts

Publish an artifact as a live link with **Publish...** in the library, or **Share** on an artifact card.

### Access Levels

| Level | Who can open the live page |
|-------|----------------|
| **Public** | Anyone with the link |
| **Passphrase** | Anyone with the link and the passphrase |
| **Domain** | Anyone who signs in with a verified email from an allowed domain |
| **Team** | Members of your team, and anyone you send a private link to |
| **Project** | Members of the project, and anyone you send a private link to |
| **Private** | Only you, and anyone you send a private link to |

### Showing a Page to Your Team in Explore

**Show to my team in Explore** lets your organization find one of your own live pages in Explore, under **Your team**. The page can be **Public**, **Passphrase** or **Domain**. It is off until you turn it on, in the publish dialog or later in **Manage access...**.

- Members of your organization open the page without the passphrase or the email check. Everyone else still needs it, and the link does not change.
- The page shows your name and avatar.
- Access ends when a member leaves the organization, when you leave it, or when you turn the switch off. A passphrase page someone already opened can stay open for up to 15 minutes. Clicking **Sign out** ends it at once in that browser. A tab left open keeps the time limit, even if you are signed out from another device.

The switch appears while your organization is selected in the profile menu and Explore is available.

### Sharing With Your Organization

> **Availability:** An administrator turns organization sharing on. Until then, **Share with organization** and the **Organization** filter do not appear.

**Share with organization** gives your organization its own copy of an HTML artifact. Your own artifact does not change, and editing it later does not change the copy. Other artifact types cannot be shared yet.

**Preview** shows the copy exactly as the organization will see it, and the dialog tells you what was left out before you share:

- Scripts do not run, so interactive parts of the page stop working
- Images and fonts loaded from other sites are not included
- Styling too large to keep is dropped
- A copy can be up to 5 MB

Choose what **Everyone in** the organization gets - **No access**, **Can view** or **Can edit**. In the copy's **Access** dialog you can change that later, and give one person **Can view**, **Can edit** or **Can manage**. Owners and managers of the organization can always manage a copy. Access ends when someone leaves the organization.

Open a copy from the **Organization** segment of the Artifacts library. On its page you can:

- **Update** it from any version of one of your own HTML artifacts. If someone replaced it while you were choosing, you are told who, and you can look at their version first. **Undo** puts the previous version back.
- **Access** - change who can open it
- **Delete earlier versions** - keeps only the current one
- **Delete** - restorable for 30 days from **Recently deleted** in the same segment

The 20 most recent versions are kept, for 90 days after each is replaced. Copies count toward your organization's storage.

### Library Actions

Each artifact has a **More actions** menu with:

- **Open** and **Open in new tab**
- **Copy live link**, **Manage access...** and **Unpublish** for a live artifact, or **Publish...** for one that is not
- **Rename**
- **Download**
- **Open source notebook** or **Open source project**, when the artifact came from one
- **Share with organization**, when your organization shares artifacts
- **Delete...**, which can also take down the artifact's live page

---

## Troubleshooting

### React Preview Is Disabled

If you see "React Viewer Disabled", an administrator has to enable the React viewer. The **Code** tab still shows the source.

### Diagram Not Displaying

- Verify Mermaid syntax is correct
- Try a simpler diagram first

---

## Related Features

- [Notebooks](./notebooks.md) - Where artifacts are created
- [Projects](./projects.md) - Organize artifacts in projects
- [Quest Master](./quest-master.md) - Task workflows
