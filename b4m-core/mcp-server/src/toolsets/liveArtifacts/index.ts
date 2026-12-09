import { listLiveArtifactComments } from './comments';
import { getLiveArtifact } from './getPage';
import { listLiveArtifacts } from './listPages';
import { manageLiveArtifactShareLink } from './shareLinks';
import { publishLiveArtifact } from './publish';
import { replyToLiveArtifactComment } from './replyComment';
import { stageLiveArtifactUpload } from './stageUpload';
import { unpublishLiveArtifact } from './unpublish';
import { updateLiveArtifact } from './update';

export const liveArtifactTools = [
  publishLiveArtifact,
  stageLiveArtifactUpload,
  updateLiveArtifact,
  manageLiveArtifactShareLink,
  unpublishLiveArtifact,
  listLiveArtifacts,
  getLiveArtifact,
  listLiveArtifactComments,
  replyToLiveArtifactComment,
];
