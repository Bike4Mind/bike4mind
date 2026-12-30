---
title: AI Models & Language Support
description: Comprehensive guide to supported AI models and configuration options
sidebar_position: 2
last_reviewed: 2026-12-16
tags: [ai-models, configuration, llm]
---

# AI Models & Language Support

Bike4Mind supports AI models for text generation, image generation, video generation, and speech-to-text, so you can choose the model that fits your task.

> **Model Availability:** Your organization's administrator can restrict the providers and models your organization may use. If you don't see a model or provider listed below in your model selector, it may be disabled for your organization. Contact your organization administrator to request access to additional models or providers.

## Choosing a model

Each provider lists current models first. Expand **Older models** at the bottom of a provider group to select a superseded model. Search includes older models even when their group is collapsed, and clearing the search restores the group's previous state.

If the model you currently have selected is an older model, its card stays visible without expanding the group. Older models also remain available in your Favorites and Recommended sections. Models that are no longer available are still hidden.

## Supported Text Models

### Choose reasoning effort in web chat

In the **AI Settings** dialog, open **Advanced Settings** and choose **Reasoning Effort** on a supported OpenAI or adaptive Claude model. **Auto** follows the **Thinking** setting and the model's defaults; the other choices request a specific effort. **None** appears only on Claude models that can turn thinking off.

On adaptive Claude models, an explicit effort overrides the separate **Thinking** setting. **None** turns reasoning off even when Thinking is on; another level enables reasoning even when Thinking is off. **Auto** follows Thinking and the model's defaults.

Your preference is shared across models. Web chat adjusts it for each attempt, including a fallback: an unsupported **None** is raised to the model's lowest effort, and **Extra High (Best)** becomes **High (Best)** on OpenAI models where the app does not offer **Extra High (Best)**. GPT-5.2 keeps **Extra High (Best)**. Opening settings on a model that does not offer your saved level resets the preference to **Auto**; previewing a different model leaves it alone.

If the selector is missing on an older Claude model, use its separate **Thinking** control instead. A model that does not support thinking has no reasoning-effort selector.

The lists below cover the main models Bike4Mind ships with. Your model picker shows what is enabled for your organization. A model that a provider adds later can appear once your server's model discovery finds it; an administrator may need to enable it first.

### OpenAI Models

- **GPT-6.2 Astra**, **GPT-6.2 Sol**, **GPT-6.1 Terra**, **GPT-6 Luna**
- **GPT-5.6 Sol**, **GPT-5.6 Luna**, **GPT-5.6 Terra**
- **GPT-5.5**, **GPT-5.4** (plus **Mini** and **Nano**), **GPT-5.2**, **GPT-5.1**
- **GPT-4.1** and **GPT-4.1 Mini**
- **GPT-4o** and **GPT-4o Mini**

### Anthropic Models (Claude)

Anthropic models are listed from both the Anthropic API and AWS Bedrock, except the Claude Fable models, which are available through the Anthropic API only, and Claude Opus 4.5, which is available through AWS Bedrock only.

- **Claude Fable 5.2**, **Claude Fable 5.1**, and **Claude Fable 5** - Built for complex, long-running agentic tasks. Their safety classifiers can decline some requests, including benign security or life-sciences work; when that happens the request continues on a Claude Opus fallback model rather than failing.
- **Claude Opus 5.5**, **Claude Opus 5**, **Claude Opus 4.8**, **Claude Opus 4.7**, **Claude Opus 4.6**, and **Claude Opus 4.5** (AWS Bedrock)
- **Claude Sonnet 5.5**, **Claude Sonnet 5**, **Claude Sonnet 4.6**
- **Claude Haiku 5.5** - Anthropic's fastest model, for high-volume, latency-sensitive work
- **Claude Haiku 4.5**

### Google Gemini Models
- **Gemini 4 Neon**, **Gemini 4 Hydrogen**, **Gemini 4 Carbon**
- **Gemini 3.8 Flash**, **Gemini 3.5 Flash**, **Gemini 3 Flash Preview**
- **Gemini 3.5 Flash Lite**, **Gemini 3.1 Flash Lite**
- **Gemini 3.1 Pro Preview**

### xAI Models (Grok)
- **Grok 4.7**, **Grok 4.5**

### DeepSeek Models
- **DeepSeek V4 Pro** and **DeepSeek Flash** (direct API)
- **DeepSeek R1** and **DeepSeek v3.1** (via AWS Bedrock)

### Moonshot Models (Kimi)
- **Kimi K3** and **Kimi K3.1 Pro** - 1M context window (direct API)
- **Kimi K2.7 Code** and **Kimi K2.7 Code (High Speed)** - Coding-focused variants (direct API)
- **Kimi K2.6** (direct API)
- **Kimi K2.5** and **Kimi K2 Thinking** (via AWS Bedrock)

### SubQ Models (Savant)
- **SubQ Savant 1.5** and **SubQ Savant 1.4** - 4M-token context window (direct API)
- The picker shows the versions your effective SubQ key can access. Savant 1.5 is in early access. If it is missing, check which versions your key can use in the [SubQ Models API](https://docs.subq.ai/endpoints/models-api/).
- Savant always reasons before answering. **Reasoning Effort** offers Low, High (the provider default), or Max. Reasoning shares the **Max Output Tokens** budget with the answer.
- SubQ processes session content under its [Chat Completions data retention policy](https://docs.subq.ai/using-the-api/data-retention/). The provider's reasoning is not shown in chat.
- Savant supports tools and uploaded images.

### Meta Llama Models (AWS Bedrock)
- **Llama 4 Maverick 17B Instruct**
- **Llama 4 Scout 17B Instruct**

### Amazon Models (AWS Bedrock)
- **Amazon Nova Pro**

### Local Models (Ollama)

If your administrator has configured an Ollama server, the models installed on it appear in your model picker. Requests go to that server. Ollama can also serve cloud models through the same server; inference for those runs on Ollama's cloud service, so the request leaves your server.

#### Desktop: turn local thinking on or off

In Desktop, select an Ollama model that can think. The conversation's reasoning picker shows
**Thinking: On** or **Thinking: Off** instead of effort levels. In the compact composer row it is hidden while thinking is on. Open it and choose **On** to
think before answering, or **Off** to answer straight away. A model that always thinks shows
"This model always thinks." for **Off** and cannot be switched off.

The choice is saved per conversation, and a new conversation starts at **Default**, which
thinks. The same saved setting is reused when you switch models: choosing local **Off** saves
**None**, and choosing local **On** saves **Default**. On a hosted model that supports
reasoning effort, the picker shows the nearest level that model offers. Saved effort
levels such as **High** or **Medium** display as local **On** and remain unchanged until you choose a
setting. Check the picker after switching models if you want a different effort level.

For local Ollama setup in Desktop, see [Local models](../desktop/local-models.md). For server
setup, see the [self-hosting guide](../self-host/index.md); the CLI's
[direct Ollama connection](../cli/local-models.md) is a separate setup.

### Retiring Soon

The model picker hides a model from the date shown. Move saved notebooks, agents, and API calls to a current model before then.

| Model | Hidden from the picker on |
|-------|---------------------------|
| GPT-4o and GPT-4o Mini | 2027-01-14 |
| GPT-Image-2 | 2027-02-10 |
| Gemini 2.5 Flash Image | 2027-03-15 |
| Llama 4 Maverick, Llama 4 Scout, and DeepSeek R1 (AWS Bedrock) | 2027-03-30 |

Models whose date has passed, such as GPT-5, GPT-5 Mini, GPT-5 Nano, o3, GPT-4 Turbo, Claude Sonnet 4.5, and Gemini 2.5 Pro, no longer appear in the picker. For developers: where a retirement is scheduled, `GET /api/v1/models` (API key with `me:read`, `ai:chat`, or `ai:generate`) returns it in `deprecation_date`.

## Supported Image and Video Models

### Image
- **GPT-Image-2**, **GPT-Image-2.5 Sunburst**, and **GPT-Image-2.5 Flare** (OpenAI)
- **Gemini 3 Pro Image** (Nano Banana Pro), **Gemini 3.1 Flash Image** (Nano Banana 2), and **Gemini 2.5 Flash Image** (Nano Banana) (Google)
- **FLUX Pro Ultra** and **FLUX Pro 1.1** (Black Forest Labs)
- **FLUX Kontext Pro** and **FLUX Kontext Max** - Image-to-image transformation (Black Forest Labs)
- **FLUX.2** (Max, Pro, Flex, Klein), **FLUX 3 Image**, and **FLUX 3 Image Klein** (Black Forest Labs)
- **Grok Imagine (Quality)** (xAI)

GPT-Image-1, GPT-Image-1.5, and GPT-Image-1 Mini no longer appear in the picker.

### Video
- **Gemini Omni Flash** (Google)
- **Grok Imagine Video 1.5** (xAI)
- **FLUX 3 Video** (Black Forest Labs)

FLUX 3 Video generates text-to-video clips from 5 to 20 whole seconds at 16:9, 9:16, or 1:1. Select 720p (BFL HD, $0.15 per second) or 1080p (BFL FHD, $0.24 per second). A five-second clip has a provider cost of $0.75 or $1.20 respectively, before conversion to credits. Through the API, `draft: true` requests a faster preview at 720p only, at $0.06 per second. Audio is on by default; set `audio: false` for a silent clip.

Resolution names represent BFL output classes. At 16:9, HD delivers 1280 x 704 and FHD delivers 1920 x 1088. See [BFL video specifications](https://docs.bfl.ai/flux_3/flux3_video) and [provider pricing](https://bfl.ai/pricing).

If FLUX 3 Video is missing from your available models, check that your BFL API key is configured and that the model is enabled by your administrator.

Veo 3.1 Fast was retired on 2026-10-22 and no longer accepts new jobs; use Gemini Omni Flash instead.

## Speech-to-Text Models

- **Whisper-1** (OpenAI)
- **Amazon Transcribe** (AWS)

## Model Configuration

### Temperature (0.0 - 2.0)
Controls randomness in responses. New sessions start at 0.9.

Not every model accepts a custom temperature. The **Temperature** field is hidden for models that reject it, including Claude Opus 4.7 and newer, Claude Sonnet 5 and newer, the Fable models, Claude Haiku 5.5, the direct-API Kimi and DeepSeek models (not the AWS Bedrock ones), and the SubQ Savant models. It is fixed at 1.0 for OpenAI reasoning models and GPT-5.5. Gemini thinking models run at Google's default temperature, so this setting does not apply to them.

### Max Output Tokens
Set with the **Max output tokens** slider, up to the selected model's ceiling. The reserved output tokens come out of the model's context window, and the rest is left for input.

### Advanced Settings

#### Streaming
- The **Stream** checkbox turns real-time token-by-token generation on or off
- Shown for models other than image models

#### Images per prompt
- When an image model is selected, **Image options** in the **Add files and more** menu next to the message box offers **Images per prompt**, from 1 to 4
- More images cost proportionally more credits

#### Thinking
- The **Thinking** tool in the tools section of **AI Settings** reasons step by step before responding, with a token budget you can tune (16000 by default)
- Available for models that report thinking support. A model that always thinks shows "This model always thinks before responding", and a model without support shows "Not supported by the selected model"

## API Keys & Custom Models

### Bring Your Own Keys
- Use your own provider keys for OpenAI, Anthropic, Google Gemini, xAI, Moonshot (Kimi), DeepSeek, SubQ, Black Forest Labs, Voyage AI, TypeSafe, and ElevenLabs
- Manage them under **Provider keys (BYOK)** in **Profile > API Keys**

### Ollama Integration
- An administrator enables Ollama and sets the Ollama backend address in the admin settings
- The models installed on that server appear in the model picker

### Need a Model Enabled?

If a model or provider you need isn't available in your model selector, contact your organization administrator. They can:
- Enable or disable specific models for your organization
- Configure which providers are active

---

## Related Features

- [Notebooks](./notebooks.md) - Where you use AI models
- [Research Mode](./research-mode.md) - Compare multiple models side-by-side
- [Profile & Settings](./profile-settings.md) - Manage API keys
- [Image Generation](./image-processing-generation.md) - Image model usage
