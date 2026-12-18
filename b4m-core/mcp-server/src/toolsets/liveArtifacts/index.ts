import { listLiveArtifactComments } from './comments';
import { getLiveArtifact } from './getPage';
import { liveArtifactCommentsResource, liveArtifactResource } from './liveArtifactResources';
import { listLiveArtifacts } from './listPages';
import { manageLiveArtifactShareLink } from './shareLinks';
import { publishLiveArtifact } from './publish';
import { replyToLiveArtifactComment } from './replyComment';
import { stageLiveArtifactUpload } from './stageUpload';
import { triageCommentsPrompt } from './triageCommentsPrompt';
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
export const liveArtifactResources = [liveArtifactResource, liveArtifactCommentsResource];
export const liveArtifactPrompts = [triageCommentsPrompt];
