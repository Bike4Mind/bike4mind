import { manageLiveArtifactShareLink } from './shareLinks';
import { publishLiveArtifact } from './publish';
import { stageLiveArtifactUpload } from './stageUpload';
import { unpublishLiveArtifact } from './unpublish';
import { updateLiveArtifact } from './update';

export const liveArtifactTools = [
  publishLiveArtifact,
  stageLiveArtifactUpload,
  updateLiveArtifact,
  manageLiveArtifactShareLink,
  unpublishLiveArtifact,
];
