// Never run: consumers.imports.test.ts reads it to show that a consumer's own type import is caught.
import type { ChatService } from '../../../chat/ChatService';

export type HeldService = ChatService | null;
