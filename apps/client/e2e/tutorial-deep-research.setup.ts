import { setupSpecUser } from './helpers/spec-setup';

// A brand-new account. Credits keep the composer up: at zero it is replaced by the out-of-credits banner,
// although the walk itself never calls a model.
setupSpecUser({
  key: 'tutorial-deep-research',
  authFile: 'tutorial-deep-research-user.json',
  initialCredits: 5000,
});
