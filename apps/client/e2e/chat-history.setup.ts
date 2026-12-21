import { setupSpecUser } from './helpers/spec-setup';

// The spec mints a throwaway user per test so each sidenav holds only that test's chats; this user
// only backs the project's storage state.
setupSpecUser({ key: 'chatHistory', authFile: 'chat-history-user.json' });
