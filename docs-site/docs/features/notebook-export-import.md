---
title: Notebook Export & Import
description: Export and import your notebooks for backup, migration, and data portability
sidebar_position: 11
tags: [export, import, backup, data-portability]
---

# Notebook Export & Import

Export and import your notebooks for backup, migration, and data portability.

## Overview

**Export**: Download your notebooks as a JSON file, or convert the export to Excel, Word or Markdown
**Import**: Upload and restore notebooks from exported JSON files
**Use Cases**: Data backup, moving notebooks between accounts, data portability

## Export Features

### Accessing Export

1. Open your user profile
2. Navigate to the **Settings** tab, then the **General** sub-tab
3. In the **Notebooks** card, click **Export All**

### Export Options

#### Content Selection

All five switches are on by default.

- **Knowledge Files**: Include the knowledge files attached to each notebook
- **Artifacts**: Include the notebook's artifacts, each with its newest content
- **Tools**: Include the notebook's tools. Each tool is exported as its id, name and creation date only
- **Agents**: Include the notebook's agents. Each agent is exported as its id, name, description and creation date only
- **Images**: Include the images in chat messages

#### Privacy & Metadata

- **Include Usage Metadata** (on by default): Export each message's model, token usage, total response time and context window usage
- **Anonymize Export** (off by default): Leaves your user id out of the file's `exportedBy` field and out of the file name. It does not change notebook content, so review chat text and attachments yourself before sharing
- **Maximum File Size for Embedding**: Set a limit in MB, from 1 to 100 (default 10). A knowledge file above the limit is referenced by its storage key instead of embedded
- **Export Format**: **JSON (Full Data)**, **Excel (.xlsx)**, **Word (.docx)** or **Markdown (.md)**. Only JSON can be imported back

#### Filtering Options

- **Date Range**: Optional **From Date** and **To Date**. They filter on when a notebook was last updated

### Export Process

1. Configure your export options
2. Click **Export Notebooks**
3. When the export finishes, the dialog shows "Export Complete!" with the notebook and message counts, the file size and the attachment count (knowledge files, artifacts, tools and agents added together)
4. Click **Download Export File**. For the JSON format the file opens from a download link that is valid for 1 hour. For the Excel, Word and Markdown formats the file is converted in your browser first and saved as `notebooks-export-<date>.xlsx`, `.docx` or `.md`
5. The JSON file is named `notebooks-<user>-<date>.json` (`notebook-<user>-<date>.json` when a single notebook is exported). `<user>` is the first 8 characters of your user id, or `user` when you anonymize

### Export Format

The web notebook export creates a v1 JSON file. This is an abbreviated example:

```json
{
  "exportVersion": "1.0.0",
  "exportedAt": "2024-01-15T10:30:00Z",
  "exportedBy": "your-user-id",
  "platform": "bike4mind",
  "notebooks": [
    {
      "id": "507f1f77bcf86cd799439011",
      "name": "My Notebook",
      "chatHistory": [...],
      "knowledge": [...],
      "artifacts": [...],
      "tools": [...],
      "agents": [...]
    }
  ]
}
```

`exportedBy` is left out when you anonymize the export.

### Directory bundle format (v2)

The versioned v2 format is a directory. A bundle writer stores one JSON object per line in
`collections/<name>.jsonl`, writes external bytes under `files/`, then writes `manifest.json`
last, so a directory without `manifest.json` is an incomplete write. The web notebook
export and import still use the single-file v1 JSON format; the web import rejects any
`exportVersion` other than `1.0.0`.

```text
manifest.json
collections/notebooks.jsonl
collections/chat-messages.jsonl
collections/knowledge.jsonl
collections/artifacts.jsonl
collections/tools.jsonl
collections/agents.jsonl
files/<sha256>
```

The manifest's `exportVersion` is `2.0.0`, `platform` defaults to `bike4mind`, and `exportedAt` is
an ISO timestamp. An optional `exportedBy` field is also allowed. Its `collections` map is extensible: each name records a relative `path`,
`count` of JSONL rows, byte length (`bytes`), and lowercase SHA-256 of the exact UTF-8 bytes
(including the final newline). `files` lists external file paths with byte length and SHA-256;
JSONL files appear only under `collections`. All paths are relative to the bundle root.
Manifest timestamps must have a valid calendar date and a time with seconds, in UTC or with a numeric offset. A timestamp whose seconds are 60 is rejected. Invalid metadata is rejected before the writer writes any bundle entry.

The manifest has no checksum of itself. A reader checks every listed byte length, checksum,
and collection count before importing, and rejects paths that are absolute or contain `..` segments.

Notebook records contain metadata rather than nested arrays. Each chat message, knowledge
file, artifact, tool, and agent record carries a `notebookId` matching a notebook record's
`id`. A knowledge record with local bytes uses `contentPath` (rather than inline base64)
to refer to an entry under `files/`; missing source bytes may leave a `contentUrl` reference
that cannot be restored without access to the original source. Other collection names may
be added by producers without changing the manifest format.
Only `notebooks` is required; a reader treats a missing child collection as empty.
Message `images` may contain `{ "contentPath": "files/<sha256>" }` for embedded image bytes,
or a string storage reference if the producer exported images as keys. Consumers need
access to the original storage system for a string reference.
The notebook bundle reader limits stored records and files plus reconstructed base64
references to 64 MiB, and rejects a bundle that goes over.

The published [manifest JSON Schema](https://docs.bike4mind.com/schemas/export-v2/manifest.schema.json)
and [notebook](https://docs.bike4mind.com/schemas/export-v2/notebook.schema.json),
[chat message](https://docs.bike4mind.com/schemas/export-v2/chat-message.schema.json),
[knowledge](https://docs.bike4mind.com/schemas/export-v2/knowledge.schema.json),
[artifact](https://docs.bike4mind.com/schemas/export-v2/artifact.schema.json),
[tool](https://docs.bike4mind.com/schemas/export-v2/tool.schema.json), and
[agent](https://docs.bike4mind.com/schemas/export-v2/agent.schema.json) record schemas
describe the notebook collections. A complete [sample bundle manifest](https://docs.bike4mind.com/schemas/export-v2/sample/manifest.json)
links to the example JSONL and file entries in the same directory. A JSON Schema validates one record at a time, so it does not check references between files.

## Import Features

### Accessing Import

1. Open your user profile
2. Navigate to the **Settings** tab, then the **General** sub-tab
3. In the **Notebooks** card, click **Import**

### Import Methods

#### File Upload

- Drag and drop an exported JSON file, or click to browse
- Only `.json` files are supported
- The hosted service accepts uploads up to 1 GB; a self-hosted instance accepts up to 100 MB

#### JSON Data

- Paste exported JSON data directly
- Shows "Invalid JSON format" if the text does not parse

### Import Options

#### Conflict Resolution

A duplicate is one of your notebooks with exactly the same name as a notebook in the file.

- **Skip existing notebooks**: Ignore notebooks with existing names
- **Rename duplicates**: Add a numbered suffix to duplicate names (for example "Notebook (1)"). This is the default
- **Overwrite existing**: Delete the existing notebook's chat history and replace it with the imported one, and update its summary and tags. Imported knowledge files, artifacts, tools and agents are added to the ones it already has
- **Merge chat history**: Add the imported chat history to existing notebooks, along with any imported knowledge files, artifacts, tools and agents

#### Content Selection

All four switches are on by default.

- **Knowledge Files**: Import attached documents
- **Artifacts**: Import artifacts. An artifact whose export carries no content is not imported
- **Tools**: Import tools
- **Agents**: Import agents

#### Advanced Options

- **Preserve Original IDs** (off by default): Keep source IDs for chat messages and artifacts (useful for developers). An artifact whose id already exists is not imported. Knowledge files, tools and agents always receive new IDs, and a notebook the import creates gets a new ID
- **Name Prefix (Optional)**: Add a prefix to the name of each notebook the import creates. Duplicates are detected on the name in the file, without the prefix

### Import Process

1. Select import method (file or JSON)
2. Configure import options
3. Upload file or paste JSON data
4. Click **Import Notebooks**
5. The file uploads and the import runs in the background
6. You receive a notification in your inbox when the import is complete. Its title is "Notebook Import Successful", "Notebook Import Completed With Issues" or "Notebook Import Failed"

## Use Cases

### Moving notebooks between accounts

- Export the notebooks from the source account
- Import the JSON file into the target account, with **Preserve Original IDs** off (the default)
- Embedded knowledge file content is imported, as long as the file is under the platform's maximum file size and within your storage quota. Images in a notebook export are embedded as base64 data, and the importer does not restore base64 images. It keeps an image only when its entry is a storage key that belongs to the importing account

### Backup and restore

- Export your notebooks to a JSON file, and restore them by importing that file
- Knowledge files above **Maximum File Size for Embedding**, and message images embedded as base64 data, are not restored

## Data Handling

### Security

- Exports include each notebook's chat prompts and replies as written, plus the contents of knowledge files up to the size limit and the images in messages. Anything you pasted into a chat, such as a key or token, is in the file
- The anonymize option leaves your user id out of the `exportedBy` field and the file name, and does not change the rest of the content

### Performance

- The export dialog shows a progress bar while it runs
- The import dialog says large imports may take a few minutes
- The import runs in the background and notifies your inbox when done
- You can have one import running at a time. If you start another, you get an inbox message titled "Import Already in Progress" and the new one is skipped

### Compatibility

- **Web JSON Format Version**: 1.0.0; directory bundles use 2.0.0
- The web import accepts only files whose `exportVersion` is `1.0.0`; any other version is rejected as unsupported

## Limitations

### Current Restrictions

- Knowledge files larger than the **Maximum File Size for Embedding** limit are referenced by storage key rather than embedded, and are not restored on import
- Only the JSON format can be imported
- The size limit does not apply to images, which are embedded whatever their size

### Known Issues

- Image exports may be large due to base64 encoding
- Timestamps in the file are ISO 8601 strings

## Troubleshooting

### Export Issues

- **Missing Content**: Check that the **Content to Include** switches for it are on
- **No notebooks found**: The export answers "No notebooks found to export" when nothing matches your account and date range

### Import Issues

- **Invalid Format**: Verify the file is valid JSON from a web export with `exportVersion` `1.0.0`
- **Missing Attachments**: Files referenced by storage key in the export are not copied during import. The inbox message lists the first 5 import issues
- **Nothing imported**: If any notebook in the file fails, the whole import is rolled back and you get a "Notebook Import Failed" inbox message

### Data Validation

- The import checks that the file has an `exportVersion`, that it is a supported version, and that it has a `notebooks` array with at least one notebook

## Best Practices

### For Users

- Review exported data before sharing
- Anonymization only removes your user id, so read the content before sharing it publicly

### For Developers

- Use `preserveIds: true` for same-platform migrations, remembering it applies to chat messages and artifacts only

## API Reference

### Export Endpoint

```
POST /api/notebooks/export
```

**Request Body:**

```json
{
  "notebookIds": ["507f1f77bcf86cd799439011", "67dbe18a7f9cf1fa5d9686aa"],
  "includeKnowledge": true,
  "includeArtifacts": true,
  "includeTools": true,
  "includeAgents": true,
  "anonymize": false,
  "includeMetadata": true,
  "includeImages": true,
  "maxFileSize": 10485760,
  "fromDate": "2024-01-01T00:00:00Z",
  "toDate": "2024-12-31T23:59:59Z"
}
```

**Field constraints:**

| Field                | Constraint                                                                                                                                                |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `notebookIds`        | 24-character hex notebook ids, 1 to 50 entries. **Omit the field to export everything you own**; an empty array is rejected rather than treated as "all". |
| `fromDate`, `toDate` | Either a full ISO timestamp or a bare `YYYY-MM-DD`. A bare date carries no offset, so it is read as a UTC day, and a bare `toDate` covers that whole day. |
| `maxFileSize`        | Bytes, positive number (default 10485760). Files above the limit are referenced by storage key instead of embedded.                                       |

**Responses:**

| Status | When                                                                     |
| ------ | ------------------------------------------------------------------------ |
| `200`  | Export succeeded. The body carries `data.downloadUrl` (valid for 1 hour) plus counts and size, not the notebooks themselves. |
| `400`  | The request body was rejected. `errors[]` names the offending field.     |
| `404`  | The account owns no notebooks matching the request.                      |
| `500`  | An unexpected server failure. The message is "Export failed. Please try again later." |

### Import Endpoint

```
POST /api/notebooks/import
```

The request body carries the options and the byte size of the file you will upload:

```json
{
  "conflictResolution": "rename",
  "preserveIds": false,
  "importKnowledge": true,
  "importArtifacts": true,
  "importTools": true,
  "importAgents": true,
  "namePrefix": "Imported - ",
  "size": 1048576
}
```

- `conflictResolution`: `"skip"`, `"overwrite"`, `"rename"` (default) or `"merge"`
- `preserveIds`: boolean, chat messages and artifacts only (default `false`)
- `importKnowledge`, `importArtifacts`, `importTools`, `importAgents`: booleans (default `true`)
- `namePrefix`: string (optional)
- `size`: required, the exact byte length of the export file, a positive integer up to 1 GB

The response is `{ "success": true, "uploadUrl": "...", "importId": ... }`. You then upload the export file with an HTTP `PUT` to `uploadUrl`; the import runs in the background and a notification is sent to your inbox when it is done.

---

## Related Features

- [Notebooks](./notebooks.md) - The notebooks you export and import
- [Chat History Import](./chat-history-import.md) - Import from ChatGPT or Claude
- [Profile & Settings](./profile-settings.md) - Access export/import settings
- [Knowledge Management](./knowledge-management.md) - Manage the knowledge files in your notebooks
