import {
  canonicalizeEmail,
  emailDomainCandidates,
  isRandomLookingTag,
  plusAddressTagOf,
  type INetworkMeta,
  type IUserDocument,
} from '@bike4mind/common';
import { adminSettingsRepository, disposableDomainRepository, User } from '@bike4mind/database';
import { userService } from '@bike4mind/services';
import { isTorExit } from '../security/torExit';
import { countUsernamePatternSignups } from '../security/usernamePatternSignups';
import { createSignupRiskCollector } from './signupNetworkSignals';

/** Only persisted account facts and trusted server observations may enter a grant decision. */
export function createSignupGrantRiskCollector(network?: INetworkMeta) {
  const collectNetwork = createSignupRiskCollector(network);
  return async (user: IUserDocument): Promise<userService.SignupRiskSignals> => {
    const [networkSignals, torExit, usernamePatternSignups] = await Promise.all([
      collectNetwork(user),
      // What was recorded at signup wins: the list moves on, so asking again later answers for today.
      user.signupMeta?.isTorExit ?? (network ? isTorExit(network.ip) : null),
      countUsernamePatternSignups({ userId: user.id, username: user.username, createdAt: user.createdAt }),
    ]);
    const signals = {
      ...networkSignals,
      challengeVerified: user.signupMeta?.challengeVerified ?? null,
      torExit,
      usernamePatternSignups,
    };
    const email = user.email;
    const canonical = email ? canonicalizeEmail(email) : null;
    if (!email || !canonical) return signals;

    const collision = await User.exists({ freeCreditClaimEmail: canonical, _id: { $ne: user.id } }).maxTimeMS(2000);
    const blockedDomain = await userService.isAdminBlockedEmailDomain(email, {
      adminSettings: adminSettingsRepository,
    });
    const sources = await disposableDomainRepository.disposableSources(emailDomainCandidates(email));
    const plusTag = plusAddressTagOf(email);
    return {
      ...signals,
      canonicalEmailCollision: collision !== null,
      plusAddressTag: plusTag !== null,
      randomPlusAddressTag: plusTag !== null && isRandomLookingTag(plusTag),
      blockedDomain,
      disposableDomain: userService.isDisposableEmail(email) || sources.length > 0,
    };
  };
}
