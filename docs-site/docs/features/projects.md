---
title: Projects - Organize Your Work
description: How to use Projects to organize notebooks, files, and collaborate with team members
sidebar_position: 3
tags: [projects, organization, collaboration]
---

# Projects - Organize Your Work

Projects help you group related notebooks, knowledge files, and team members together. Use them to organize work by topic, client, or initiative.

## Overview

A project contains:
- **Notebooks** - Related conversation sessions
- **Files** - Knowledge documents for reference
- **Members** - Team collaborators
- **System Prompts** - Project-wide AI context

---

## Creating a Project

Enter a **Project Name** and **Description**, optionally add files and notebooks under **Add Files and Notebooks**, then click **Create Project**.

1. Select **Projects** in the sidebar
2. Click **New Project**. If you have no projects yet, the page shows "No projects yet" and a **Create your first project** button instead
3. Fill in the dialog and click **Create Project**

The **Projects** card on the **Gears** page by default also has a **Create a project** button that opens the Projects page.

### Project Settings

| Field | Limit | Description |
|-------|-------|-------------|
| Name | 50 characters | Must be unique among your projects |
| Description | 500 characters | What the project is about |

---

## Managing Notebooks in Projects

### Adding Notebooks

**From the Project:**
1. Open your project
2. Go to the **Notebooks** tab
3. Click **Add Notebooks**
4. Search and select notebooks to add
5. Click the add button, which shows how many you selected (for example **Add 2 items**)

**From a Notebook:**
1. Open the notebook's three-dot menu in the sidebar
2. Select **Add to project**
3. Search for and choose the target project, then click **Add**

### Removing Notebooks

1. In the project's **Notebooks** tab, find the notebook you want to remove
2. Open its **More** menu
3. Select **Remove from project**
4. Click **Remove** to confirm

> **Note:** Removing a notebook from a project doesn't delete it. The notebook remains in your library.

### Searching & Filtering

- Use the search bar to find notebooks by name
- Filter by tag with the **Filter by tag** menu
- Sort by name, A to Z or Z to A

---

## Managing Files

Attach knowledge files to your project for shared reference.

### Adding Files

**Upload New Files:**
1. Go to the **Project Files** tab
2. Drag files onto the file list, or click **Upload Files**
3. Files are processed and added to the project

**Add Existing Files:**
1. Click **File Browser**
2. Browse your knowledge library
3. Select files, then click **Add N Files to Project** (the button shows how many you selected)

### File Actions

- **View** - Click the eye icon on a file to see its contents
- **Remove from project** - Open the file's **More** menu (three dots) and choose **Remove from project** (doesn't delete the file)
- **Search** - Type in the **Search files** box to find files by name
- **Sort** - Use the sort buttons to order files by name or by date (most recently updated first, or oldest first)

---

## Collaboration & Members

Share projects with team members for collaborative work.

### Inviting Members

1. Go to the **Members** tab
2. Click **Add Members**
3. Enter your teammate's full email address
4. Then either:
   - Select the matching users and click **Add N members** (for example **Add 2 members**) to send the invitations, or
   - If no one on Bike4Mind matches, click the **Invite ... by email** option (it shows the address you typed). The invitation is sent right away; there is no separate Add step

An invited user sees the invitation under **Pending invitations** on their Projects page and can click **Accept** or **Decline**.

The **Team Up** gear on the **Gears** page pays out once a teammate with a verified email joins one of your projects. Ask your teammate to accept the invitation and verify their email, then return to **Gears**. Your own account must also meet the requirements the gear card shows, such as a verified email.

### Managing Members

- **Members list** - The tab lists active members. The project owner also sees pending invitations
- **Revoke access** (project owner only) - Open a member's **More** menu (three dots) and choose **Revoke access**
- **Remove invite** (project owner only) - For a pending invitation, open its **More** menu and choose **Remove invite**
- **Leave Project** - Remove yourself from a shared project

### What Members Can Do

| Action | Owner | Member |
|--------|-------|--------|
| View project, notebooks and files | Yes | Yes |
| Add notebooks, files and system prompts | Yes | Yes |
| Invite members | Yes | No |
| Edit project | Yes | No |
| Delete project | Yes | No |
| Leave project | No | Yes |

Members you invite from the **Members** tab get read and update access, which is why they can add notebooks, files and system prompts. They do not get permission to share the project, so they do not see **Add Members**.

---

## System Prompts

Add project-wide AI context that applies to all conversations.

### What Are System Prompts?

System prompts are instructions or context given to AI before your conversation. When you send a message in a notebook that belongs to the project, the project's enabled system prompts, project files, and files linked to the project's other notebooks are added to the AI's context. This works however you open the notebook: from the project page, the sidebar, search or a direct link.

### Adding System Prompts

1. Go to the **System Prompts** tab
2. Add a file containing your prompt in one of these ways:
   - Click **Upload Files** to upload a new file, or drag it onto the drop zone
   - Click **File Browser**, select existing files, then click **Add N Files to Project**
3. The prompt is added and enabled by default

### Managing System Prompts

- **Enable/Disable** - Use the toggle switch on a prompt to turn it on or off without removing it
- **View** - Click the eye icon to see the content of the prompt
- **Delete** - Open the prompt's menu (three dots) and choose **Delete**. This removes the prompt from the project; the file stays in your library

---

## Project Cards

On the Projects page, each project shows:

- **Name** - Project title
- **Description** - Brief summary
- **Owner** - The project owner's name
- **Updated** - How long ago the project last changed
- **Counts** - Number of notebooks, knowledge files, and members

### Quick Actions

Click the menu on a project card to:
- **Edit** - Update name and description (owner only)
- **Delete** - Remove the project (owner only)

---

## Tips & Best Practices

### Organizing Projects

- **One project per initiative** - Don't overload projects
- **Descriptive names** - Make projects easy to find
- **Regular cleanup** - Remove outdated notebooks and files

### Collaboration

- **Invite early** - Add members when starting work
- **Use system prompts** - Maintain consistency
- **Document in descriptions** - Explain the project's purpose

### With Notebooks

- **Keep a notebook in one project** - Project context then applies however you open the notebook

---

## FAQ

### Can a notebook be in multiple projects?

Yes, notebooks can belong to multiple projects. This is useful when a conversation is relevant to several initiatives.

If you have access to more than one of those projects, open the notebook from the page of the project you want to use. Opened any other way, it gets no project context, because Bike4Mind cannot tell which project you mean.

### What happens when I delete a project?

Deleting a project removes the organizational container. Notebooks and files within the project are NOT deleted - they remain in your library. The confirmation says the action cannot be undone.

### Can I transfer project ownership?

Currently, project ownership cannot be transferred. The original creator remains the owner.

---

## Related Features

- [Notebooks](./notebooks.md) - Create conversations within projects
- [Knowledge Management](./knowledge-management.md) - Manage project files
- [Organizations & Teams](./organizations-teams.md) - Team-level collaboration
