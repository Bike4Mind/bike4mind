import { setupSpecUser } from './helpers/spec-setup';

// The spec mints a fresh owner and guest per test, so each share starts from a clean send budget and
// an empty chat list; this user only backs the project's storage state.
setupSpecUser({ key: 'share', authFile: 'share-user.json' });
