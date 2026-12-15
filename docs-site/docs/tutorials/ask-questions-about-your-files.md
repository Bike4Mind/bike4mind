---
title: Ask questions about your own files
description: Upload documents to your Bike4Mind file library, add them to a chat, ask questions about them, and export the chat
sidebar_position: 3
last_reviewed: 2026-12-15
tags:
  - tutorial
  - files
---

# Ask questions about your own files

In this tutorial you go past the Quickstart's one-off attachment: you keep documents in your file library, add them to a chat, and question them there.

**What you'll build:** a chat that answers from two or three of your own documents, exported as a Word file you can share. It takes about 15 minutes.

## Prerequisites

- A Bike4Mind account at [app.bike4mind.com](https://app.bike4mind.com). See the [Quickstart](../getting-started/index.md).
- Two or three documents to ask about, for example PDF, Word (`.docx`), Markdown, CSV or plain-text files. Older `.doc` and `.rtf` files are not accepted. Each file must be smaller than the size limit, which is 30 MB unless your administrator changed it.

## 1. Upload files to your library

1. In the sidebar, select **Files Manager**. The file browser opens.
2. Open the **Upload Files** menu and select **From device**.
3. Choose your documents.

A message confirms the upload, for example "Uploaded: 3 files". The files stay in your library, so you can reuse them in any chat later.

## 2. Add the files to a chat

1. Select **New Chat** in the sidebar.
2. Select **Files Manager** again.
3. Switch the view to **List**, then select each document you uploaded. Selecting a file again clears it.
4. Select **Add 3 Files to Notebook** (the number matches your selection). The file browser closes and a message lists the files you added.

The files now belong to this chat. Once the chat has notebook files, the line below the message box shows a chip such as **3 notebook files**. Its tooltip reads "Kept with this notebook and sent with every message". Select the chip to see the list in the **Notebook files** panel.

You can also add library files from the message box: select the **+** button (**Add files and more**), then **Add from File Browser**.

## 3. Ask about the files

Type a question that needs the documents, for example "Summarize each document in two sentences, then list anything they disagree on", and send it.

The model answers using the files. When it searches your files to answer, the reply also shows **Sources** with one chip per file it used, labelled **Personal library**. Select a chip to open that file beside the chat. Whether a reply shows sources depends on whether the model searched, so not every answer has them.

Ask a follow-up, such as "Which document is the most recent, and how can you tell?". The files stay with the chat, so you do not add them again.

## 4. Export the chat

1. In the sidebar, hover over the chat and select **Chat options** (the menu button on its row).
2. Select **Export**, then **Word (.docx)**.

A message confirms the export, for example `Exported "<chat name>" to Word`. The same menu offers **Excel (.xlsx)**, **Plain text (.txt)** and **HTML (.html)**, and **Copy as Markdown** copies the chat to your clipboard.

## Next steps

- [User Files](../files/user-files.md) - more about the file library.
- [Call the API from a script](./call-the-api-from-a-script.md) - ask a model questions from your own code.
- [Notebooks - AI Chat Sessions](../features/notebooks.md) - what else a chat can hold.
