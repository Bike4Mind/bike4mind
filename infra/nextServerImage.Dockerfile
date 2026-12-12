# The hosted Next server function as a Lambda container image (infra/nextServerImage.ts). The build context
# is the OpenNext server bundle as SST would zip it, plus the server-image-index.mjs wrapper. The base is
# pinned by digest (the multi-arch index); the function is x86_64, so the build passes --platform.
FROM public.ecr.aws/lambda/nodejs:24@sha256:0fddbce4ac2b7a1c2417c70bd060e34fbfe0507af824aa6e4a1d88f40d08af17

COPY . ${LAMBDA_TASK_ROOT}/
