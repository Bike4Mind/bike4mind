import { parentPort } from 'node:worker_threads';
import type { ArtifactCompileRequest } from '@shared/artifactCompile';
import { compileArtifact } from './compile';

parentPort?.on('message', (request: ArtifactCompileRequest) => {
  void compileArtifact(request).then(result => parentPort?.postMessage(result));
});
