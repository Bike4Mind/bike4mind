import { getArtifact, listArtifacts } from './artifacts';
import { continueNotebookPrompt } from './continueNotebookPrompt';
import { notebookResource } from './notebookResource';
import { readNotebook } from './readNotebook';
import { searchNotebooks } from './searchNotebooks';

export const notebookTools = [searchNotebooks, readNotebook, listArtifacts, getArtifact];
export const notebookResources = [notebookResource];
export const notebookPrompts = [continueNotebookPrompt];
