import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { LOAD_SERVER_BUNDLE_IN_INIT } from './nextServerInit';
import {
  copyBundleForImage,
  handlerFileExtension,
  serverHandlerWrapper,
  serverImageCommand,
} from './nextServerImageWrapper';

/**
 * Packages the hosted Next server function as a Lambda container image (10 GB uncompressed limit) instead of
 * a zip (250 MiB unzipped, not raisable). Per tier, via the deployer's WEB_SERVER_IMAGE variable; off, the
 * function is SST's zip and nothing here creates a resource.
 *
 * SST 4.17.1 only builds Python functions as images, so this uses two seams of sst.aws.Function:
 * - hook.postbuild copies the built bundle into an image context with our own handler wrapper, because
 *   SST's server-index.mjs only exists inside its zip;
 * - transform.function swaps the zip fields on the final aws.lambda.Function for the pushed image digest.
 *
 * The image is built with the plain docker CLI, not @pulumi/docker-build, which boots a buildx_buildkit
 * builder container that times out on the self-hosted deploy runner (see infra/chatCompletion.ts).
 */
// TEMPORARY, dropped before merge: on for this PR's preview stage only, so the shared preview variables stay off.
export const WEB_SERVER_IMAGE = process.env.WEB_SERVER_IMAGE === 'true' || $app.stage === 'pr9981';

const KEPT_IMAGES = 5;

type ServerArgs = sst.aws.FunctionArgs;
type BuiltContext = { contextDir: string; tag: string };

// Prints only the pushed digest on stdout; docker and aws output go to stderr. An immutable tag that is
// already in the repository is reused as is, so a redeploy of the same bundle skips the build.
const BUILD_AND_PUSH = `set -eu
digest() {
  aws ecr describe-images --region "$REGION" --repository-name "$REPOSITORY_NAME" \\
    --image-ids imageTag="$TAG" --query 'imageDetails[0].imageDigest' --output text 2>/dev/null
}
if existing=$(digest) && [ -n "$existing" ] && [ "$existing" != "None" ]; then
  echo "$existing"
  exit 0
fi
aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$REGISTRY" >&2
docker buildx build --platform linux/amd64 --provenance=false --sbom=false --load \\
  -f "$DOCKERFILE" -t "$REPOSITORY_URL:$TAG" "$CONTEXT_DIR" >&2
docker push "$REPOSITORY_URL:$TAG" >&2
digest`;

function plainInjections(injections: ServerArgs['injections']): string[] {
  if (!Array.isArray(injections) || !injections.every(item => typeof item === 'string')) {
    throw new Error(
      'nextServerImage: expected the server injections as a plain string array, as SST 4.17.1 passes them to ' +
        'transform.server. Call packageServerAsImage before anything wraps them in an output.'
    );
  }
  return injections;
}

function imageRepository() {
  const repository = new aws.ecr.Repository('FrontendServerImageRepository', {
    name: `${$app.name}-${$app.stage}-web-server`.toLowerCase(),
    imageTagMutability: 'IMMUTABLE',
    imageScanningConfiguration: { scanOnPush: true },
    // Lets `sst remove` delete a preview's repository with its images in it.
    forceDelete: true,
  });
  new aws.ecr.LifecyclePolicy('FrontendServerImageLifecycle', {
    repository: repository.name,
    policy: JSON.stringify({
      rules: [
        {
          rulePriority: 1,
          description: `Keep the last ${KEPT_IMAGES} images`,
          selection: { tagStatus: 'any', countType: 'imageCountMoreThan', countNumber: KEPT_IMAGES },
          action: { type: 'expire' },
        },
      ],
    }),
  });
  // Lambda pulls the image with its own service principal; granting it here means Lambda never has to
  // rewrite the repository policy itself on CreateFunction. Scoped by account: the function's name is
  // autonamed, so an ARN condition could only be a function wildcard.
  const pullPolicy = new aws.ecr.RepositoryPolicy('FrontendServerImagePull', {
    repository: repository.name,
    policy: $jsonStringify({
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'LambdaPull',
          Effect: 'Allow',
          Principal: { Service: 'lambda.amazonaws.com' },
          Action: ['ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'],
          Condition: { StringEquals: { 'aws:SourceAccount': aws.getCallerIdentityOutput().accountId } },
        },
      ],
    }),
  });
  return { repository, pullPolicy };
}

/**
 * Switches the Next server function described by `args` (transform.server) to a container image. Call it
 * before anything turns `args.injections` into an output; it composes with an existing transform.function.
 */
export function packageServerAsImage(args: ServerArgs): void {
  const handler = args.handler;
  if (typeof handler !== 'string') throw new Error('nextServerImage: expected a plain server handler');
  const injections = [...plainInjections(args.injections), LOAD_SERVER_BUNDLE_IN_INIT];
  const streaming = args.streaming ?? false;
  if (typeof streaming !== 'boolean') throw new Error('nextServerImage: expected a plain streaming flag');
  const dockerfile = path.join($cli.paths.root, 'infra/nextServerImage.Dockerfile');

  let resolveBuilt: (built: BuiltContext) => void = () => {};
  const built = new Promise<BuiltContext>(resolve => {
    resolveBuilt = resolve;
  });
  const previousPostbuild = args.hook?.postbuild;
  args.hook = {
    ...args.hook,
    postbuild: async dir => {
      if (previousPostbuild) await previousPostbuild(dir);
      // SST passes the bundle path relative to the app root; the push command runs in another directory.
      const contextDir = `${path.resolve($cli.paths.root, dir).replace(/[\\/]+$/, '')}-image`;
      const bundleHash = copyBundleForImage(dir, contextDir);
      const wrapper = serverHandlerWrapper({
        handler,
        handlerFileExtension: handlerFileExtension(dir, handler),
        injections,
        streaming,
      });
      writeFileSync(path.join(contextDir, wrapper.fileName), wrapper.content);
      const tag = createHash('sha256')
        .update(bundleHash)
        .update(wrapper.content)
        .update(readFileSync(dockerfile))
        .digest('hex');
      resolveBuilt({ contextDir, tag });
    },
  };

  // SST runs hook.postbuild inside an apply on the function's build inputs, which never runs during a preview
  // when a linked resource is still to be created; waiting on `built` there would hang the preview. A preview
  // never runs the push either, so the context is reported as unknown instead.
  const context: $util.Output<BuiltContext> = $util.runtime.isDryRun()
    ? ($util.output($util.unknown) as $util.Output<BuiltContext>)
    : $output(built);
  const { repository, pullPolicy } = imageRepository();
  const push = new command.local.Command(
    'FrontendServerImagePush',
    {
      create: BUILD_AND_PUSH,
      environment: {
        CONTEXT_DIR: context.contextDir,
        DOCKERFILE: dockerfile,
        TAG: context.tag,
        REGION: aws.getRegionOutput().region,
        REPOSITORY_NAME: repository.name,
        REPOSITORY_URL: repository.repositoryUrl,
        REGISTRY: repository.repositoryUrl.apply(url => url.split('/')[0]),
      },
      // A recreated repository is empty, so the push must rerun even for an unchanged bundle.
      triggers: [context.tag, repository.arn],
    },
    { dependsOn: [repository, pullPolicy] }
  );
  const image = push.stdout.apply(stdout => stdout.trim());

  const previousFunctionTransform = args.transform?.function;
  args.transform = {
    ...args.transform,
    function: (fnArgs, opts, name) => {
      if (typeof previousFunctionTransform === 'function') previousFunctionTransform(fnArgs, opts, name);
      else if (previousFunctionTransform) Object.assign(fnArgs, previousFunctionTransform);
      fnArgs.packageType = 'Image';
      fnArgs.imageUri = $interpolate`${repository.repositoryUrl}@${image}`;
      fnArgs.imageConfig = { commands: [serverImageCommand(handler)] };
      // An image function takes none of these; the image carries the code and the runtime.
      fnArgs.handler = undefined;
      fnArgs.runtime = undefined;
      fnArgs.s3Bucket = undefined;
      fnArgs.s3Key = undefined;
      fnArgs.layers = undefined;
    },
  };
}
