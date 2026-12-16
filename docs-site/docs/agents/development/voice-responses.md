---
title: Voice Responses
sidebar_position: 6
description: "How you speak a prompt, start a voice call, and choose the assistant's voice in Bike4Mind."
last_reviewed: 2026-12-16
---

# Voice Responses

This page covers the voice controls in the chat input toolbar and the voice setting in your profile.

## Speak a prompt

The microphone button (tooltip **Prompt via Voice**) turns your speech into a text prompt. It shows while the chat input is empty.

1. Select **Prompt via Voice** and speak.
2. Select the check mark (**Confirm recording**) to stop. To discard the recording, use **Cancel recording**.
3. Bike4Mind shows "Transcribing...", then sends the transcript as your message.

The reply to a spoken prompt is an ordinary text reply. If the message cannot be sent yet, the transcript is kept in the chat input instead. When credits are enforced and your balance is used up, the microphone button is disabled. It is also hidden during a Voice v2 call.

## Voice calls

A voice call is a spoken conversation: the assistant listens and answers out loud. Whether you see a voice call button depends on your administrator's settings:

- With realtime voice turned on (the `voiceRealtimeEnabled` setting), you see a button with the tooltip **Voice call**.
- Otherwise, with Voice v2 turned on (the `voiceV2Enabled` setting), you see the Voice v2 button. Its tooltip says it works with any model.
- With neither turned on, administrators and developers can see a separate voice session button when the `enableVoiceSession` setting is on.

The **Voice call** and Voice v2 buttons show while the chat input is empty, you are not dictating a prompt, and Temporary chat is off (or a Voice v2 call is already live). Their tooltip shows the cost of a call in credits per minute, billed by the second. When credits are enforced and your personal credit balance (not an organization's) is too low to start a call, the tooltip instead shows how many credits a call needs to start, and that unused credits are refunded; selecting the button then opens the Credits dialog instead of starting a call. You can have at most two voice calls open at once.

During a Voice v2 call, a status pill shows **Connecting**, **Listening**, **Speaking** or **Reconnecting**, and you end the call with the red **End voice call** button.

## Choose the assistant's voice

In **Profile > Settings > General**, the **Voice Preferences** section has an **Assistant Voice** picker:

- **Use system default**, or one of Alloy, Cedar, Echo, Marin and Shimmer.
- **Test Voice** plays the selected voice reading the text in **Test Text**. With **Use system default** selected, it plays Alloy.

The section says the choice is for voice sessions, and that you need to start a new voice session for a change to take effect. The choice is used by the separate voice session (the administrator and developer button above) and as the voice for OpenAI text to speech when no voice is requested. The **Voice call** and Voice v2 calls do not use it. The system default is the administrator's **Default Assistant Voice** setting, which defaults to `alloy`.

## Next steps

- [AI Agents Documentation](../index.md) - an overview of agents.
