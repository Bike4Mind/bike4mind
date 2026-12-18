---
title: Image Generation & Editing
description: Create and edit images using AI with support for multiple providers including OpenAI and Flux
sidebar_position: 8
last_reviewed: 2026-12-16
tags: [images, ai-generation, editing, creative]
---

# Image Generation & Editing

Create images and edit existing ones using AI image models. Bike4Mind offers models from several providers, including OpenAI, Black Forest Labs (FLUX), Google and xAI.

## Generating Images

### How to Generate

**Using the model list in AI Settings:**

1. Open **AI Settings** and set the model filter to **Image models**
2. Choose an image model (for example, FLUX Pro 1.1 or GPT-Image-2)
3. Type a description of the image you want
4. Send your message

Once the model generates your image, you can view, copy, download, or edit the result.

### Available Models

#### OpenAI (GPT-Image)

- **GPT-Image-2**, **GPT-Image-2.5 Sunburst** and **GPT-Image-2.5 Flare**
- **Quality options**: Low, Medium and High. The GPT-Image-2.5 models also offer Extra High and Max
- **Sizes**: these models offer the presets 1024x1024, 1536x1024, 1024x1536, 2048x2048, 2048x1152, 3840x2160 and 2160x3840

#### Other providers

- **Gemini 3 Pro Image**, **Gemini 3 Pro Image Preview**, **Gemini 3.1 Flash Image** and **Gemini 2.5 Flash Image** (Google)
- **Grok Imagine (Quality)** (xAI)

#### Flux (Black Forest Labs)

- **FLUX Pro 1.1**: Professional quality standard generation
- **FLUX Pro Ultra**: Premium quality, sized by aspect ratio
- **FLUX Kontext Pro and Kontext Max**: Transform an existing image based on a prompt; they need an input image
- **FLUX.2 Max, Pro, Pro (Preview), and Flex**: Generate images or transform attached images with up to eight input images in total
- **FLUX.2 Klein 9B, Klein 9B (Preview), and Klein 4B**: Smaller models with up to four input images in total
- **FLUX 3 Image and FLUX 3 Image Klein**: Generate images or transform attached images with up to ten input images in total

To use FLUX.2 or FLUX 3 references, attach images to your current message, select one of those
models, and describe the result. The first attached image and every additional reference count toward the
model's total input limit. These transformations use image generation; masked editing uses the
separate image editing model. FLUX.2 Klein and FLUX 3 models do not offer prompt upsampling, and
FLUX 3 Image does not take a seed or an output format, so those settings have no effect on it.

### Generation Settings

The settings you see depend on the model. They are in **Image Generation Settings**, which you open from the Image Generation row in Tools.

| Setting                | Description                                                              |
| ---------------------- | ------------------------------------------------------------------------ |
| **Quality**            | Low, Medium, High (GPT-Image models); Standard or HD (other models)      |
| **Image Size**         | Choose dimensions, for models that take a size                           |
| **Aspect Ratio**       | Choose a ratio, for models that take one                                 |
| **Images per prompt**  | 1-4, in the image options of the composer's plus menu                    |
| **Safety Tolerance**   | 0 (strictest) to 2 (most permissive), for FLUX models                    |
| **Prompt Upsampling**  | Enhances prompt quality, for FLUX models that support it                 |

---

## Editing Images

### Inpainting (Edit Parts of an Image)

Edit specific areas of a generated image while keeping the rest intact:

1. Click **Edit Image** on a generated image
2. In the **Edit Image** dialog, brush over the areas you want to change
3. Describe the full new image in the prompt box, not just the brushed area
4. Click **Save** to submit the edit

Use **Clear** to remove the mask and **Cancel** to close the dialog. The **Brush Size** slider runs from 1 to 100.

When Studio images are available to you, the same button reads **Edit in Studio** and opens the image in Studio instead, where you paint a mask and click **Use this mask**.

### Transforming Images With Prompts

FLUX Kontext Pro and Kontext Max transform an existing image and need an input image. FLUX.2 and FLUX 3 models take attached images as references, as described under [Available Models](#available-models).

---

## Working with Generated Images

### Image Actions

Generated images show these buttons:

| Action             | Description                                      |
| ------------------ | ------------------------------------------------ |
| **Save Image**     | Save the image to your files                     |
| **Copy Image**     | Copy it to the clipboard                         |
| **Download Image** | Save it to your device                           |
| **Edit Image**     | Open the editor (**Edit in Studio** when Studio images are available) |

Click an image to open a larger preview with the same buttons.

### Multiple Images

When a prompt produces several images, the preview shows "Image 1 of N". Use the arrow buttons or the left and right arrow keys to move between them, and Escape to close.

---

## Tips for Better Results

### Writing Effective Prompts

1. **Be specific**: "A golden retriever playing in autumn leaves at sunset" works better than "a dog"
2. **Include style**: Mention artistic styles like "watercolor," "photorealistic," or "digital art"
3. **Describe composition**: Specify "close-up," "wide shot," or "from above"
4. **Add atmosphere**: Include lighting, mood, and environment details

### Common Prompt Elements

- **Subject**: What's the main focus?
- **Style**: Photorealistic, cartoon, oil painting, etc.
- **Lighting**: Dramatic, soft, golden hour, studio
- **Mood**: Peaceful, energetic, mysterious
- **Details**: Colors, textures, specific features

---

## Credit Usage

Image generation uses credits based on:

- **Model**: Different models have different costs
- **Quality and size**: For OpenAI models, both affect the price
- **Quantity**: More images per prompt cost proportionally more

The Image Generation row in Tools and the image model picker show the selected model and an estimated credits-per-image at your saved settings before you send. Free self-hosted models show as Free.

FLUX.2 uses a flat credit charge per generated image at the model's first-megapixel rate. Larger
outputs and reference images do not increase that charge. This is a product price, rather than a
quote of the provider's full megapixel cost.

FLUX 3 also uses a flat credit charge per generated image, set at the price of the provider tier that
covers the largest size you can pick. Smaller sizes do not reduce that charge.

See your credit usage in the **Usage** tab of your profile.

---

## Troubleshooting

### Image Not Generating

- Make sure you have an image model selected (in AI Settings, filter by **Image models**)
- Check you have sufficient credits
- Image generation needs an image generation API key (for example BFL or OpenAI) in Profile > API Keys, added and activated, or an admin-configured key
- Try a simpler prompt first

### Too Many FLUX.2 or FLUX 3 Inputs

Count the primary image and additional references together: FLUX.2 Max, Pro, and Flex accept eight
inputs; FLUX.2 Klein accepts four; FLUX 3 Image and FLUX 3 Image Klein accept ten. A continued
conversation may carry forward its previous image as the primary.
Remove references or start a fresh request if the generation reports that the total is too high.

### Poor Quality Results

- Add more detail to your prompt
- Try a different model
- Raise the **Quality** setting
- Specify the style you want

### Edit Not Working as Expected

- Make sure your mask covers the right areas
- Describe the full new image, not only the masked area
- Try a smaller edit area first

---

## Related Features

- [Notebooks](./notebooks.md) - Where images are generated
- [Knowledge Management](./knowledge-management.md) - Work with the files you save

## FLUX 3 region edits through the API

`POST /api/v1/image-edits` supports up to eight regions on `flux-3-image` and `flux-3-image-klein`. Each region has its own instruction and a normalized bounding box in **vertical-first** order: `[y_min, x_min, y_max, x_max]`.

For example, this request targets the top part of an existing image:

```json
{
  "model": "flux-3-image-klein",
  "sessionId": "<notebook-id>",
  "image": "https://example.com/source.png",
  "fabFileIds": [],
  "prompt": "Replace the selected sky with a starry night",
  "edit_regions": [{ "prompt": "A clear night sky filled with stars", "bbox": [0, 0, 0.4, 1] }]
}
```

Use a source image URL the service can fetch and your notebook's ID. These models take no mask: omit `fabFileIds` or send an empty array. Up to nine `referenceImageFabFileIds` may accompany the source. Without `edit_regions`, the same models support ordinary prompt-based editing.

Coordinates must be between 0 and 1, with each minimum below its maximum. They are rounded to the provider's 0-1000 grid; a box that collapses on that grid is rejected. Invalid boxes or more than eight regions return 422. Regions supplied to another model, or a mask supplied to FLUX 3, return 400. The response is a queued quest; poll it until it completes to retrieve the edited image.

Region selection is currently an API capability. The chat's paint-mask editor continues to use its existing editing models.
