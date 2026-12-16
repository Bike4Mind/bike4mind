---
title: Embeddings
description: Discover embedding models and create vectors through an OpenAI-compatible API.
sidebar_position: 6
last_reviewed: 2026-12-16
---

# Embeddings

You create text vectors with `POST /api/v1/embeddings` and discover the available models with
`GET /api/v1/embedding-models`. Authenticate with an API key carrying `ai:generate`, or a JWT.
Use your deployment's base URL; the hosted URL is `https://app.bike4mind.com/api/v1`.

For every field, see **AI** in the [API reference](https://app.bike4mind.com/api/v1/docs). This page covers
how the endpoints behave.

## Discover models

```bash
curl https://app.bike4mind.com/api/v1/embedding-models \
  -H 'Authorization: Bearer <your-api-key>'
```

The `models` array lists the models registered for your resolved provider credentials, with each
model's dimensions, input limit, task-hint support and price. A model with no published credit rate
is left out, since the embeddings endpoint refuses it. The list is returned whole, without pagination.

Dimensions have one of three forms:

| Kind       | Accepted widths                         |
| ---------- | --------------------------------------- |
| `fixed`    | The `native` width                      |
| `range`    | Any integer from `min` through `native` |
| `discrete` | A width in `values`                     |

Write and search your own vector index with the same model and width. Vectors of
different widths, or from different models, cannot be compared directly. Changing the model does not convert
existing vectors.

## Create vectors

```bash
curl https://app.bike4mind.com/api/v1/embeddings \
  -H 'Authorization: Bearer <your-api-key>' \
  -H 'Content-Type: application/json' \
  -d '{"model":"text-embedding-3-small","input":["A quiet cycling route"],"dimensions":512}'
```

The response follows the OpenAI embeddings shape, with one entry in `data` per input. Billing
reserves credits before the provider call, refunds on provider failure and settles using
provider-reported input tokens when available. Only OpenAI models are counted with their own tokenizer,
so for every other model the reservation adds a 25% margin to the estimated tokens.

### OpenAI SDK

```python
from openai import OpenAI

client = OpenAI(
    api_key="<your-api-key>",
    base_url="https://app.bike4mind.com/api/v1",
)
result = client.embeddings.create(
    model="text-embedding-3-small",
    input=["A quiet cycling route"],
    dimensions=512,
    encoding_format="float",
)
vector = result.data[0].embedding
```

Send strings, rather than arrays of token IDs. If you use LangChain's Python `OpenAIEmbeddings`,
set `check_embedding_ctx_length=False` so it sends strings.

### Task hints

Set optional `input_type` to `document` while indexing or `query` while searching. Voyage models,
Gemini and Cohere map the hint to their provider's retrieval task. Models without task hints ignore
it. Omit the field to leave the provider's default; Cohere Embed v4 then embeds the input as a document.
In the OpenAI SDK, use `extra_body={"input_type": "query"}`.

### Dimensions and base64

Omit `dimensions` for the native width. OpenAI `text-embedding-3-*` accepts every positive integer
up to its native width. Other models follow the dimensions reported by the model list.
Set `encoding_format` to `base64` for the little-endian float32 bytes of each vector, encoded as a
base64 string; the default is `float`.

## Providers

OpenAI, Voyage and Gemini models need that provider's API key: the one saved in your account, otherwise
the platform's own. Ollama models need an Ollama server that an admin has enabled, or `OLLAMA_BASE_URL` on a
self-hosted install. Amazon Bedrock models use the AWS credentials of the environment the app runs in, and
are offered only on the hosted deployment, never on a self-hosted install. Provider registration and
credentials determine which entries you see.

Cohere Embed v4 is registered only when the operator sets `BEDROCK_COHERE_EMBED_MODEL_ID` to an accessible
Bedrock model or inference-profile ID in the deployment environment before deploying. Its public model ID
remains `cohere.embed-v4:0`. Its input rate is $0.12 per million tokens, as listed for Embed 4 on
[AWS's Bedrock pricing page](https://aws.amazon.com/bedrock/pricing/).

## Limits and errors

Each input must fit the selected model's `max_input_tokens`. A request accepts at most 2,048 strings,
300,000 input tokens in total, and 196,608 output values (`input count * dimensions`). For example,
1,536 dimensions permits at most 128 inputs. Split larger jobs into several requests.

Errors use the shared Bike4Mind error envelope with an `error` message, rather than OpenAI's error
body. For each status code and `errorCode`, see
`POST /api/v1/embeddings` in the [API reference](https://app.bike4mind.com/api/v1/docs).
