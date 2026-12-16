---
title: Notebooks - AI Chat Sessions
description: How to start a notebook, attach files, use message actions, set AI options and use temporary chat
sidebar_position: 2
last_reviewed: 2026-12-16
tags: [notebooks, chat, sessions, core-feature]
---

# Notebooks - AI Chat Sessions

Notebooks are the core of your Bike4Mind experience. Each notebook is a conversation with AI that you can return to.

## Getting Started

### Creating a New Notebook

1. Click **New Chat** in the sidebar
2. Start typing your message in the input area
3. Press **Enter** to send (or **Shift+Enter** for a new line). Inside a list or a code block, or while the mentions menu is open, **Enter** does not send

### Navigating Your Notebooks

- **Favorites** - Favorite notebooks are listed in a Favorites section of the sidebar
- **Projects** - Select notebooks in the sidebar and use the **Add to project** bulk action

### Temporary Chat

Turn on **Temporary chat** with the button in the header of a new notebook (the button's tooltip reads "Turn on temporary chat"), before you send the first message. The button shows only on a new chat, and not inside a project or in Data Lake mode. A temporary chat:

- Works as usual while it is open
- Is left out of notebook lists and searches
- Cannot be shared, copied, added to a project or moved to another workspace
- Cannot have its artifacts published or be turned into an agent
- Is not used for memory extraction
- Is erased after you close it, once a one-hour grace period has passed (the cleanup runs every hour). A chat that was never closed is erased after 24 hours without activity. A temporary chat under a legal hold, or with a message or file under one, is not erased while the hold is in place

---

## Input Options

### Text Input

- **@mentions** - Type `@` to pick an agent from the mentions menu

### File Attachments

Attach files to provide context for your conversation:

- Select the **+** button (**Add files and more**), then **Upload from Computer**
- Drag and drop files into the chat
- Paste an image into the message box
- Use **Upload from Google Drive** in the same menu. Until Google Drive is linked, the item reads **Connect Google Drive** and links it first

### Voice Input

When your administrator has turned on realtime voice calls, a **Voice call** button shows in the composer while the message box is empty, you are not dictating a prompt, and Temporary chat is off. The call view has **Mute microphone** and **Mute voice replies** controls.

---

## Working with Messages

### Message Actions

Each message has a **More options** menu. Depending on the message and your access, it includes:

| Action | Description |
|--------|-------------|
| **Edit** | Edit the prompt or the reply |
| **Pin** / **Unpin** | Mark important messages |
| **Delete** | Remove the message (asks "Delete Message?" first) |
| **Fork Notebook** | Fork a new notebook from this message. When more than one workspace is available, the item is **Fork into** and you pick the destination |
| **Quickstart** | Start a new notebook from this message |

Each reply also has a copy button and a **Download** button. **Download** saves the reply as Markdown, DOCX or HTML, and also offers code files or tables it finds in the reply.

### Code Blocks

Code blocks have a copy button (tooltip **Copy code to clipboard**).

### Rich Content

Responses can include rendered Mermaid diagrams, React components, Recharts charts and HTML pages as artifacts. Math between `$$` delimiters renders as math.

---

## AI Settings

### Model Selection

Select the **AI Settings** button next to the composer to choose a model. See [AI Models](./ai-models.md) for the model guide.

### Temperature

Open the advanced AI settings and set **Temperature** between 0 and 2. Some models only support 1.0 and show the field locked, and some models do not show it.

### Special Modes

- **Research Mode** - Run the same prompt against up to four model or parameter configurations (turn it on under **Beta Features**, see [Profile & Settings](./profile-settings.md))

---

## Advanced Features

### Layout Options

When a file or artifact is open beside the chat, the viewer's layout buttons offer these options:

- **Vertical**
- **Horizontal**
- **Picture in Picture**
- **Floating Chat**
- **Hide AI**

### Smart Tools

In Fast mode the AI uses no tools. Smart mode allows them. See [Smart Tools](./smart-tools.md) for more about tools.

---

## Keyboard Shortcuts

See [Keyboard Shortcuts](./keyboard-shortcuts.md).

---

## Related Features

- [Smart Tools](./smart-tools.md) - More about AI tools
- [AI Models](./ai-models.md) - Model selection guide
- [Projects](./projects.md) - Organize notebooks
- [Agents](./agents.md) - Create custom AI assistants
- [Knowledge Management](./knowledge-management.md) - Manage documents
- [Mementos](./mementos.md) - AI memory system
