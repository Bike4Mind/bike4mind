---
title: Email Marketing
description: Create email templates and manage marketing campaigns with recipient targeting, scheduling, and delivery tracking
sidebar_position: 9
tags: [admin, email, marketing, campaigns]
---

# Email Marketing

The **Email marketing** page holds reusable email templates and the campaigns that send them to users and the waitlist. It has two views: **Templates** and **Campaigns**.

The page is in the admin sidebar under **Email marketing** and is open to full administrators only. Creating, editing, cloning, deleting, testing, sending, scheduling and cancelling all need the `settings:manage` admin permission on the server.

## Templates

### Template list

The **Templates** view lists up to 100 templates, newest first, in a table:

| Column | Description |
|--------|-------------|
| **Name** | The template name, with its slug below it. |
| **Category** | Marketing, Product updates, Newsletter, Announcements or Account emails. |
| **Subject** | The template's subject line. |
| **Status** | An **Active** or **Inactive** chip. A template used by a campaign also shows an **In use** chip; hover it to see "Cannot delete: Used by" and up to three campaign names. Only the 1,000 newest campaigns are checked. |

Hover a row to see its actions: **Edit template**, **Clone template** and, for a template no campaign uses, **Delete template**. Select **New template** to create one.

### Template operations

| Operation | What happens |
|-----------|--------------|
| **New template** | Opens the editor in create mode. After you save, you return to the list. |
| **Edit template** | Opens the editor with the template loaded. Saving keeps you in the editor. |
| **Clone template** | Creates a copy named with " (Copy)" and a `-copy` slug, set to Inactive, and opens it in the editor. |
| **Delete template** | Asks you to confirm ("This action cannot be undone."), then deletes the template. The button is hidden for templates that a campaign uses. A campaign whose template has been deleted fails when it is sent. |

### Template editor

The editor shows the form on one side and a **Template Preview** on the other. On wider screens you can drag the divider between them. An **Unsaved** chip appears next to the title while you have unsaved changes; **Back to Templates** returns to the list.

| Field | Description |
|-------|-------------|
| **Template Name** (required) | The display name. In create mode a slug is generated from the name (a number is added if the slug is taken). |
| **Description** | A short description. |
| **Category** (required) | Marketing, Product updates, Newsletter, Announcements or Account emails. An Account emails campaign still skips anyone who unsubscribed from all email. |
| **Status** | Active or Inactive. Only active templates can be chosen for a campaign. |
| **Subject Line** (required) | The email subject. Supports template variables. |
| **Preheader** | A short line, up to 255 characters, that inboxes show after the subject. It is added as hidden text at the top of the HTML and as the first line of the plain-text part. Supports template variables. |
| **HTML Content** (required) | The HTML email body. Supports template variables. |
| **Plain Text Content (Optional)** | A plain-text version, sent alongside the HTML in test emails. Campaign emails are sent with the HTML content only. |

**Save** is enabled once the name, slug, subject and HTML content are filled in.

### Available variables

Click a variable chip under **Available Variables** to copy it to your clipboard.

| Variable | Description |
|----------|-------------|
| `{{userName}}` | Recipient full name |
| `{{userFirstName}}` | Recipient first name |
| `{{userEmail}}` | Recipient email address |
| `{{recipientEmail}}` | Recipient email address (same as `{{userEmail}}`) |
| `{{appName}}` | Application name |
| `{{date}}` | Current date |
| `{{unsubscribeUrl}}` | Unsubscribe link (the editor marks it as required for marketing emails) |
| `{{preferencesUrl}}` | Link to the email preferences page, where the recipient picks which categories to get. It is the same page as `{{unsubscribeUrl}}`. |
| `{{webVersionUrl}}` | Link to the web version of the campaign (see [Web version](#web-version)) |
| `{{bonusEndsAt}}` | When the campaign's first bonus ends, in the bonus's time zone, for example `Monday, December 21, 2026, 12:00 PM CT`. `{{bonusEndsAt:<key>}}` names a bonus by its key. |
| `{{bonusClaimBy}}` | The last moment the campaign's first bonus can be claimed (its end plus the claim grace days, counted as 24-hour days, so across a daylight saving change the clock time moves by an hour), in the same format. `{{bonusClaimBy:<key>}}` names a bonus by its key. |

The template preview fills the other variables with sample values. Each recipient's own values are filled in when the campaign is sent, so these names cannot be used as campaign variables (see [Content](#content)).

The two bonus variables are filled only in a campaign that has a bonus: a template's own test email and preview leave them as written. When a campaign's content (including a campaign variable's value) uses one that none of its bonuses fills, the campaign preview lists it, the **Send** button is disabled, and sending, scheduling and test sends are refused until the bonus is added or the variable removed. A scheduled campaign that reaches its send time in that state is marked failed instead of sent.

### What's New content

When the category is **Product updates**, a **What's New Content** section loads one enabled modal tagged `whats-new` (or a spelling such as `whatsnew` or `whats_new`) created in the last 7 days (highest priority first, then newest) and shows its HTML. Select **Copy HTML** to copy it, then paste it into **HTML Content**. If none is found, the section says "No What's New modals found. Make sure modals are tagged with "whats-new"."

### Test emails

For a saved template, **Test Email** opens **Send Test Email**. Enter a **Recipient Email** and select **Send Test**. The test uses the saved template, not unsaved edits, fills the variables with test values, and prefixes the subject with `[TEST]`.

### Images in email templates

Under **HTML Content** the editor shows two buttons: **Upload image** and **Check images**.

#### Uploading an image

Select **Upload image** and choose a file. The upload accepts:

- PNG, JPEG and GIF images. SVG, WebP and other formats are rejected, because many email clients do not display them.
- Files up to 1 MB.

The server also checks the file contents, so a file whose bytes are not a PNG, JPEG or GIF image of the type it claims to be is rejected (for example, a text file renamed to `.png`), and a file that is cut short or has a damaged structure is rejected too. A rejected upload shows the reason under the button.

Every upload is scanned by content moderation before it is stored, unless image moderation is turned off in the admin settings or the deployment is self-hosted. The upload is refused, and nothing is stored, when:

- The image is blocked by content moderation. Choose a different image.
- Images can't be checked right now. Try again in a few minutes.
- You have used your daily image scanning allowance. Try again the next day.
- The scanner cannot process the image, for example because its resolution is too high. Try a smaller image.

Images over 200 KB load slowly in email. A larger image is still uploaded and inserted, and a warning under the button shows its size.

After the upload, the editor inserts an image tag at the cursor position in **HTML Content** and refreshes the preview:

```html
<img src="https://cdn.example.com/email-assets/newsletters/2026-12/3f2b8c1e-6a4d-4f0e-9b7a-2d5c8e1f4a60.png" alt="" width="600" style="display:block;max-width:100%;height:auto;border:0;" />
```

Fill in the `alt` text to describe the image. The `width` is the image's own width, capped at 600 pixels.

#### Reusing images from the library

Every uploaded image is kept in the email image library. Select **Choose from library** to browse it, newest first. Each card shows the file name, the image's size in pixels and on disk, a **Large** tag for images over 200 KB, and any product tags. Use the **Product** filter to narrow the list, and **Load more** to see older images.

Select an image, fill in **Alt text**, and select **Insert image** to insert it at the cursor position with that alt text. **Upload image** inside the library uploads a new image, tags it with the product currently filtered on, and selects it.

Uploading a file that is already in the library does not store a second copy: the upload returns the existing image's URL.

The image URL has the shape `<cdn>/email-assets/newsletters/<yyyy-mm>/<id>.<ext>`:

| Part | Meaning |
|------|---------|
| `<cdn>` | This deployment's CDN address. On deployments that serve files from the app itself, such as a self-hosted install, this is the app's file-serving address. |
| `<yyyy-mm>` | The month of the upload (UTC). |
| `<id>` | A random id generated by the server. The original file name is not used. |
| `<ext>` | `png`, `jpg` or `gif`, taken from the file contents. |

Uploaded images are public. Anyone with the URL can open them, so do not upload anything private.

#### Hiding and deleting library images

Each card in the library has an actions menu (**...**), shown when you hover over, focus or select the card:

- **Hide from library** removes the image from the library list but keeps it stored, so templates and emails that already use it keep showing it. A notice in the library offers **Undo** until you hide another image or close the library. Uploading the same file again also brings a hidden image back.
- **Delete permanently** is shown to full administrators only. It asks for a reason and for the file name to be typed, and warns when email templates still embed the image, then removes the image from storage. Once caches clear, which can take a few minutes, the image stops loading everywhere it is used, including emails that were already sent, so prefer **Hide from library** unless the image must not be served at all. The deletion request is recorded in the admin audit log. If deletion is interrupted, the card shows **Deletion pending** to full administrators. Open its actions menu and choose **Retry permanent deletion**.

#### Checking images before sending

Select **Check images** to check every image in the current **HTML Content**, including unsaved edits. The check reads each `<img>` tag's `src` and every `srcset` entry, and checks up to 50 distinct URLs. An image passes only when its URL uses `https`, is on this deployment's own CDN or app host and port, and answers with a successful response and an image content type. Images hosted anywhere else fail without being fetched. The check reads only the response status and content type, not the image data, so it does not catch a damaged image file: look at the preview as well.

The result shows "All N images OK." or the number of problems, then lists each URL with **OK** or the reason it failed:

| Reason | Meaning |
|--------|---------|
| **Not an https URL** | The URL is not an absolute `https` URL, such as an `http`, `data:`, `cid:` or relative URL. |
| **Not hosted on this site's CDN or app host** | The image is on another host, or on a port the CDN or app address does not use. Upload it with **Upload image** instead. |
| **Contains a template variable** | The URL contains `{{` or `}}`, so it cannot be checked until it is sent. |
| **Not reachable (HTTP N)** | The server answered with a non-success status, for example 403 or 404 for an image that does not exist. |
| **Not an image (type)** | The URL answered, but not with an image. SVG and WebP images also fail here. |
| **Could not be fetched** | The request failed or took longer than 5 seconds. |
| **Blocked** | The URL resolves to a private network address, or redirects to a host that is not allowed. |
| **Too many images to check** | The HTML has more than 50 image URLs. The ones past the first 50 are not checked. |

The check only passes images it can fetch over public `https`. On a deployment whose app address uses `http` or resolves to a private network address, such as many self-hosted installs and local development setups, images on that host fail as **Not an https URL** or **Blocked**, including uploaded ones.

The result clears when you edit **HTML Content**; run the check again after your changes. The check is advisory: it does not stop a test email or a campaign from being sent.

## Campaigns

### Campaign list

The **Campaigns** view lists campaigns, newest first, 25 per page:

| Column | Description |
|--------|-------------|
| **Name** | The campaign name and creation date, with a **TEST** chip for a test-mode campaign. |
| **Recipients** | Users, Waitlist, All users and waitlist, the number of specific emails, or Custom; for a test-mode campaign, the number of test addresses. |
| **Status** | Once a campaign has been sent: sending, complete, partial or failed. Also shows the last sent date, the scheduled time, and a **Cancel** button for a scheduled or sending campaign. |
| **Progress** | Sent plus failed out of total, with the failed count; "Not started" before the first send. |
| **Open rate** | Opened emails as a percentage of sent emails; "-" until an email is sent. |

You can change the page size. Hover a row for **View or edit campaign** and **Clone campaign**. Select **New campaign** to create one.

**Clone campaign** creates a draft named with " (Copy)" that keeps the template, subject, variables, offer end date, recipients and test-mode settings, with all counts reset. There is no way to delete a campaign.

### Campaign filters

Select **Filters** to show:

| Filter | Description |
|--------|-------------|
| **Exclude test campaigns** | Hides test-mode campaigns. |
| **From Date** | Shows campaigns created on or after the start of this date (midnight UTC). |
| **To Date** | Shows campaigns created up to the start of this date (midnight UTC), so campaigns created later that day are not shown. |

**Clear filters** appears once a filter is set.

### Campaign editor

The campaign editor shows five numbered steps on one side (**Template**, **Content**, **Preview**, **Audience** and **Send**) and an email preview on the other. While a campaign is sending, editing is disabled.

On a saved campaign, select **Copy link** next to **Save** to copy a link that opens the campaign. The link works for admins only.

#### Template

| Field | Description |
|-------|-------------|
| **Campaign Name** (required) | A name for the campaign. |
| **Template** (required) | One of the active templates among the 100 newest templates. Changing the template also changes the campaign's category. The template is locked while the campaign is scheduled or queued; cancel the schedule to change it. |

#### Content

| Field | Description |
|-------|-------------|
| **Subject Override (Optional)** | Replaces the template's **Subject Line**, in the preview and in the emails that are sent. Leave it blank to use the template's subject. |
| **Variables** | Extra values for this campaign. Each key fills `{{key}}` in the template's subject, preheader, HTML and plain text. Select **Add variable** to add one. |
| **Offer end date** | Adds a variable (named `offerEndsAt` by default) set to a date and time a number of hours after the send starts, shown as `YYYY-MM-DD HH:mm UTC`. Select **Add offer end date** to add it. Every recipient of one send gets the same value. Before the first send, the preview counts from now. |

Variable rules:

- A key starts with a letter, then letters, digits or underscores, up to 64 characters.
- A value can be up to 10,000 characters.
- The names in [Available variables](#available-variables) are filled in for each recipient, so they cannot be used as keys.
- A key cannot be both a variable and the offer end date.
- The offer end date is 1 to 8,760 hours after the send starts.

#### Preview

The **Preview** step shows the saved campaign as your chosen recipient will get it, using the same render as the real send. It shows "Save the campaign to preview it." while the campaign is new or has unsaved changes. When the preview of the saved campaign is ready, the step shows a **Checked** chip and **Open full preview** opens a larger view. Links in the preview use a placeholder token, so they do not work when clicked.

#### Audience

The **Audience** step holds the recipients and test mode. Recipients and test mode are locked while the campaign is scheduled or queued.

##### Recipients

| Option | Description |
|--------|-------------|
| **All Users** | All registered users with email addresses. |
| **Waitlist** | People on the waitlist (may not have accounts). |
| **All users and waitlist** | Both groups, deduplicated by email. |
| **Specific Emails** | Addresses you enter in **Email Addresses (one per line)**, separated by commas or new lines. |

A summary shows **Total**, **Eligible** and **Excluded** counts. Excluded recipients are those who unsubscribed from all email or from the template's category, plus addresses that hard-bounced or marked an earlier email as spam. Those addresses are suppressed automatically and get no more campaign email. An inline table lists the first five eligible recipients, with search; **View All N Recipients** opens the full list (the preview returns at most 100).

##### Test Mode

With **Enable Test Mode** on, emails are composed for real recipients (to preview personalization) but delivered to the addresses in **Test Email Addresses (one per line)**, and the subject is prefixed with `[TEST]`. One email is sent per test address, up to the number of recipients the campaign targets. Unsubscribed recipients are not filtered out in test mode.

#### Send

| Action | Description |
|--------|-------------|
| **Send Campaign** or **Send Test** | Sends now. For a saved campaign, disabled until the **Preview** step shows the saved version. A new campaign can use **Save & Send** directly. Also disabled when there are no eligible recipients. |
| **Schedule** | For a saved campaign still in draft status. Pick a **Send At** time in the future, then select **Schedule**. Scheduled campaigns are checked every 5 minutes. A scheduled send uses the saved recipients and does not apply Test Mode, so it emails the real recipients even when Test Mode is on. |
| **Cancel Schedule** | Cancels a scheduled send before it starts and returns the campaign to draft status. |
| **Cancel All Pending** | While a campaign is sending, cancels the emails not yet sent. |

You can send a campaign again after it finishes. Each send emails every eligible recipient again, including those who received an earlier send, and adds to the campaign's recipient count. Only a campaign in draft status can be scheduled. A campaign that has been sent, is already scheduled, or was cancelled during a send is not in draft status. If you cancel a schedule before the send starts, the campaign returns to draft and you can schedule it again.

Cancelling, from the list or the editor, stops the emails not yet sent. Emails already sent are not recalled. If the send was already queued or under way, the campaign status becomes partial.

A saved campaign also shows a **Campaign Status** box with the status, last sent time and progress.

#### Email preview

The preview shows the email as a selected recipient would see it:

- A recipient selector fills the variables with that recipient's data.
- The subject is shown with variables replaced, prefixed with `[TEST] ` in test mode.
- **Full screen preview** opens a larger view.

#### Status summary and activity history

A saved campaign also shows:

- **Email Status Summary**: Total, Sent, Failed, Pending and Processing counts (plus Cancelled once any email is cancelled), unique **Opened** and **Clicked** counts, and an **Exclude Test Emails** checkbox. **Bounced** (counted inside Failed) and **Complained** (counted inside Sent) cards appear once any email bounces or is marked as spam. Bounces and complaints can arrive a few minutes after sending, so a campaign shown as complete can turn partial when a late bounce comes in.
- **Activity History**: each email attempt, searchable by email or subject and filterable by status and date. By default it shows the last 30 days and excludes test emails. You can open an attempt to see the email that was sent.

#### Web version

Each campaign has a web version at a public link you can add to a template with `{{webVersionUrl}}` (for example, a "View in your browser" link). The page opens when the mail transport records its first successful send to a non-test recipient outside the staff domains. The campaign keeps the same link for future visits.

The page uses the template, subject and variables captured when that send run began. Later edits and subsequent sends do not change it. Links without a recorded successful send tied to their snapshot show a "not found" page.

The web version shows the campaign without anyone's personal details: the recipient name variables read "there", the recipient email variables are empty, and the unsubscribe and preferences links open the email preferences in the app's profile settings, where a signed-in reader manages their own. Search engines are asked not to index the page.

## Related Articles

- [Waitlist](./waitlist.md)
- [Invite Codes](./invite-codes.md)
