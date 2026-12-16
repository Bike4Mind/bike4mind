---
title: Chat History Import
description: Import your existing chat history from ChatGPT or Claude into Bike4Mind
sidebar_position: 12
last_reviewed: 2026-12-16
tags: [import, chatgpt, claude, migration]
---

# Chat History Import

Bring your existing conversations from ChatGPT or Claude into Bike4Mind. Your conversations are imported into your history.

## Supported Sources

### OpenAI ChatGPT
- **File type**: the `.zip` export from ChatGPT, which must contain `conversations.json`
- **Import method**: file upload, or the URL from the export email (see below)

### Anthropic Claude
- **File type**: the `.zip` export from Claude, which must contain `conversations.json`
- **Import method**: file upload, or the URL from the export email (see below)

## How to Import

### Accessing Import Feature
1. Open your profile and select the **Settings** tab (the **General** sub-tab opens by default).
2. In the **Application Settings** header, click **Import LLM History**.

### Import Process
1. **Select source**: Use the switch to choose **OpenAI** or **Claude**. For OpenAI, the dialog also shows a "Large File Warning" with an optimization script for exports that include voice conversations.
2. **Provide the export**, either:
   - **File upload**: Drag and drop your `.zip` file, or click **Choose or drag OpenAI History File** (**Choose or drag Claude History File** when Claude is selected).
   - **URL**: Paste the link from the export email. The dialog accepts only OpenAI export links and Claude email links, and picks the source from the link; any other URL shows "Invalid import URL format". Your browser downloads the file and then uploads it.
3. Click **Upload**. The upload is limited to 1 GB.
4. The file is processed in the background. You get an inbox message when the import succeeds ("LLM historical data import Succeeded") or fails ("LLM history import Failed").
5. To follow progress, click **View Import History** in the dialog. The list shows each import and lets you retry an import that failed in a way that can be retried, with the retry button (its tooltip reads **Retry import**).

You can run one import at a time. If you start another while one is active, the upload is discarded and you get an "Import Already in Progress" inbox message.

## Data Handling

- The `.zip` is stored in a dedicated import bucket, `conversations.json` is read from it, and the conversations are imported in batches of 50.
- Each conversation becomes a session in your history. Re-importing a conversation updates the existing one (matched by its source conversation ID, within your account) instead of creating a duplicate.
- A conversation that does not match the expected export format is skipped, and the rest of the import continues.
- An OpenAI conversation that does match the format but is missing a message node it refers to (its root, a reply or a child message) stops the import with an error. The batch of 50 that contains it is rolled back and later batches are not imported; batches before it stay imported.

### OpenAI Format
- Conversations are matched by `openaiConversationId`.
- A user message that has a reply and text becomes a prompt, and the assistant's replies to it are attached to that prompt. Messages are keyed by `openaiMessageId`.
- Only text parts are imported.

### Claude Format
- Conversations are matched by `claudeConversationId`.
- Messages are keyed by `claudeMessageId`.
- Alternating human and assistant messages are combined into prompt-and-reply records. Messages with no text are skipped.

## Limitations

- **File size**: 1 GB per upload.
- **Format support**: Only the `conversations.json` export from OpenAI and Claude is read.
- **Claude artifacts**: Artifact markup (`<antArtifact>` tags) is not converted. It stays in the imported message text.

## Troubleshooting

1. **Import failed**: Read the inbox message. It says whether to export your history again and upload the new file, or to try again later and contact support.
2. **Missing conversations**: Check that the export from the source service was complete. Conversations that fail validation are skipped.
3. **Large OpenAI exports**: Use the optimization script offered in the dialog to shrink exports with voice conversations before you upload.

## Privacy and Security

- After a successful import, the uploaded `.zip` is deleted from storage.
- Imported conversations belong to your account.

---

## Related Features

- [Notebooks](./notebooks.md) - Notebooks overview
- [Notebook Export & Import](./notebook-export-import.md) - Export your notebooks
- [Profile & Settings](./profile-settings.md) - Access import settings