import '../../registerMongoosePlugins';
import mongoose, { Document, Model, model, Schema } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';
import { decryptAtRest, encryptAtRest } from '@bike4mind/utils/security';
import type { IdentityProviderSecretPresence } from '@bike4mind/common';

export interface IIdentityProviderDocument extends Document {
  id: string;
  name: string;
  emailDomain: string;
  type: 'saml' | 'okta';
  isActive: boolean;

  // SAML Configuration
  samlConfig?: {
    entryPoint: string;
    issuer: string;
    cert: string;
    callbackUrl?: string;
    decryptionPvk?: string;
    privateCert?: string;
    identifierFormat?: string;
    acceptedClockSkewMs?: number;
    attributeConsumingServiceIndex?: number;
    disableRequestedAuthnContext?: boolean;

    // Attribute mappings
    attributeMappings?: {
      email?: string;
      firstName?: string;
      lastName?: string;
      name?: string;
      username?: string;
    };
  };

  // Okta Configuration (for backwards compatibility)
  oktaConfig?: {
    audience: string;
    clientId: string;
    /** Optional because it is select:false: only the *WithSecrets reads resolve it. */
    clientSecret?: string;
    /** Authorization server ID (default: 'default') */
    authServerId?: string;
    /** If true, use org-level authorization server (no /oauth2/ path) */
    useOrgAuthServer?: boolean;
  };

  createdAt: Date;
  updatedAt: Date;
  createdBy: string; // User ID who created this IDP
}

/**
 * An IdP as the admin list serves it: no secret values, plus a flag per credential saying
 * whether one is stored. See findAllWithSecretPresence.
 */
export type IdentityProviderWithSecretPresence = IIdentityProviderDocument & {
  hasSecrets: IdentityProviderSecretPresence;
};

export interface IIdentityProviderRepository {
  findByEmailDomain: (domain: string) => Promise<IIdentityProviderDocument | null>;
  findActiveByEmailDomain: (domain: string) => Promise<IIdentityProviderDocument | null>;
  findAll: () => Promise<IIdentityProviderDocument[]>;
  findActiveIDPs: () => Promise<IIdentityProviderDocument[]>;
  findActiveSamlIdpIdsByIssuer: (issuer: string) => Promise<string[]>;
  findByIdWithSecrets: (id: string) => Promise<IIdentityProviderDocument | null>;
  findAllWithSecrets: () => Promise<IIdentityProviderDocument[]>;
  findAllWithSecretPresence: () => Promise<IdentityProviderWithSecretPresence[]>;
  createIDP: (data: Partial<IIdentityProviderDocument>) => Promise<IIdentityProviderDocument>;
  updateIDP: (id: string, data: Partial<IIdentityProviderDocument>) => Promise<IIdentityProviderDocument | null>;
  deleteIDP: (id: string) => Promise<boolean>;
}

/**
 * The IdP fields that are credentials rather than configuration. Encrypted at rest and
 * `select: false` on the schema, so the default read - which is what the admin API
 * serves - carries no key material at all.
 */
const SECRET_SELECT = '+samlConfig.decryptionPvk +samlConfig.privateCert +oktaConfig.clientSecret';

function mapSecrets(
  data: Partial<IIdentityProviderDocument>,
  transform: (value: string) => string
): Partial<IIdentityProviderDocument> {
  const { samlConfig, oktaConfig } = data;
  return {
    ...data,
    ...(samlConfig
      ? {
          samlConfig: {
            ...samlConfig,
            ...(samlConfig.decryptionPvk ? { decryptionPvk: transform(samlConfig.decryptionPvk) } : {}),
            ...(samlConfig.privateCert ? { privateCert: transform(samlConfig.privateCert) } : {}),
          },
        }
      : {}),
    ...(oktaConfig
      ? {
          oktaConfig: {
            ...oktaConfig,
            ...(oktaConfig.clientSecret ? { clientSecret: transform(oktaConfig.clientSecret) } : {}),
          },
        }
      : {}),
  };
}

/**
 * Serialise a hydrated document and decrypt its secrets, for the login reads.
 * `toJSON()` widens to FlattenMaps, hence the two-step cast the write paths also use.
 */
function decryptDoc(doc: { toJSON: () => unknown }): IIdentityProviderDocument {
  return mapSecrets(doc.toJSON() as unknown as IIdentityProviderDocument, decryptAtRest) as IIdentityProviderDocument;
}

/**
 * Drop the secrets from a document on its way back to a caller. Needed on the write
 * paths only: `select: false` already keeps them out of every default read, but a
 * freshly created/updated document still holds the submitted values in memory.
 */
function stripSecrets<T extends Partial<IIdentityProviderDocument>>(doc: T): T {
  const { samlConfig, oktaConfig, ...rest } = doc;
  return {
    ...rest,
    ...(samlConfig ? { samlConfig: { ...samlConfig, decryptionPvk: undefined, privateCert: undefined } } : {}),
    ...(oktaConfig ? { oktaConfig: { ...oktaConfig, clientSecret: undefined } } : {}),
  } as T;
}

const IdentityProviderSchema = new Schema<IIdentityProviderDocument>(
  {
    name: { type: String, required: true },
    emailDomain: { type: String, required: true, unique: true },
    type: { type: String, enum: ['saml', 'okta'], required: true },
    isActive: { type: Boolean, default: true },

    samlConfig: {
      entryPoint: { type: String },
      issuer: { type: String },
      cert: { type: String },
      callbackUrl: { type: String },
      // SP key material: encrypted at rest and select:false, so only the login paths
      // that ask for it (findByIdWithSecrets) ever load it. `cert` above is the IdP's
      // PUBLIC signing certificate and is deliberately not a secret.
      decryptionPvk: { type: String, select: false },
      privateCert: { type: String, select: false },
      identifierFormat: { type: String },
      acceptedClockSkewMs: { type: Number },
      attributeConsumingServiceIndex: { type: Number },
      disableRequestedAuthnContext: { type: Boolean },

      attributeMappings: {
        email: { type: String },
        firstName: { type: String },
        lastName: { type: String },
        name: { type: String },
        username: { type: String },
      },
    },

    oktaConfig: {
      audience: { type: String },
      clientId: { type: String },
      clientSecret: { type: String, select: false },
      authServerId: { type: String },
      useOrgAuthServer: { type: Boolean },
    },

    createdBy: { type: String, required: true },
  },
  {
    toJSON: {
      virtuals: true,
    },
    toObject: {
      virtuals: true,
    },
    timestamps: true,
    versionKey: false,
  }
);

// Indexes for performance (emailDomain already has unique index from schema definition)
IdentityProviderSchema.index({ emailDomain: 1, isActive: 1 });
IdentityProviderSchema.index({ type: 1, isActive: 1 });

/** Whether two Okta audiences name the same host; trailing slashes and case are not significant. */
export function isSameOktaAudience(a: string | undefined, b: string | undefined): boolean {
  const normalize = (value: string | undefined) => (value ?? '').trim().replace(/\/+$/, '').toLowerCase();
  return normalize(a) === normalize(b);
}

class IdentityProviderRepository
  extends BaseRepository<IIdentityProviderDocument>
  implements IIdentityProviderRepository
{
  constructor() {
    super(IdentityProviderModel);
  }

  async findByEmailDomain(domain: string): Promise<IIdentityProviderDocument | null> {
    return this.model.findOne({ emailDomain: domain.toLowerCase() });
  }

  async findActiveByEmailDomain(domain: string): Promise<IIdentityProviderDocument | null> {
    return this.model.findOne({
      emailDomain: domain.toLowerCase(),
      isActive: true,
    });
  }

  async findAll(): Promise<IIdentityProviderDocument[]> {
    return this.model.find({}).sort({ createdAt: -1 });
  }

  async findActiveIDPs(): Promise<IIdentityProviderDocument[]> {
    return this.model.find({ isActive: true }).sort({ emailDomain: 1 });
  }

  /**
   * Ids of the active SAML IdPs configured with this issuer (entity ID); more than one when they
   * share an IdP. Compared trimmed, like the login check in setupSamlStrategy, since the admin form
   * stores the value as typed. Filtered here rather than in the query: there are only a few SAML IdPs.
   */
  async findActiveSamlIdpIdsByIssuer(issuer: string): Promise<string[]> {
    const wanted = issuer.trim();
    if (!wanted) return [];
    const docs = await this.model.find({ type: 'saml', isActive: true }).select('samlConfig.issuer').lean();
    return docs.filter(doc => doc.samlConfig?.issuer?.trim() === wanted).map(doc => String(doc._id));
  }

  /**
   * The login-path read: loads the encrypted fields and returns them decrypted, for the
   * SAML strategy setup and the Okta token exchange. Never use it to build an API
   * response - use `findById`, which cannot carry the secrets at all.
   */
  async findByIdWithSecrets(id: string): Promise<IIdentityProviderDocument | null> {
    // A non-ObjectId id can never address a row - report no such row, not a CastError the
    // calling route cannot attribute. Same contract as `BaseRepository.findById`.
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    const doc = await this.model.findById(id).select(SECRET_SELECT);
    if (!doc) return null;
    return decryptDoc(doc);
  }

  /** `findAll` counterpart for the login paths (see findByIdWithSecrets). */
  async findAllWithSecrets(): Promise<IIdentityProviderDocument[]> {
    const docs = await this.model.find({}).select(SECRET_SELECT).sort({ createdAt: -1 });
    return docs.map(decryptDoc);
  }

  /**
   * The admin-list read: every IdP plus which credentials are actually stored, and no
   * credential values. Needed because the plain reads cannot answer "is this configured?"
   * at all - the fields are select:false - which would otherwise leave an IdP saved with a
   * blank secret looking identical to a working one in the admin UI. Presence is computed
   * here, inside the only layer that loads secrets, so no value reaches a response.
   */
  async findAllWithSecretPresence(): Promise<IdentityProviderWithSecretPresence[]> {
    const docs = await this.model.find({}).select(SECRET_SELECT).sort({ createdAt: -1 });
    return docs.map(doc => {
      const json = doc.toJSON() as unknown as IIdentityProviderDocument;
      // Two-step cast for the same reason decryptDoc needs one: a serialised document is a
      // plain object, so it does not satisfy the Document half of the intersection.
      return {
        ...stripSecrets(json),
        hasSecrets: {
          decryptionPvk: !!json.samlConfig?.decryptionPvk,
          privateCert: !!json.samlConfig?.privateCert,
          clientSecret: !!json.oktaConfig?.clientSecret,
        },
      } as unknown as IdentityProviderWithSecretPresence;
    });
  }

  async createIDP(data: Partial<IIdentityProviderDocument>): Promise<IIdentityProviderDocument> {
    if (data.emailDomain) {
      data.emailDomain = data.emailDomain.toLowerCase();
    }
    const result = await this.model.create(mapSecrets(data, value => encryptAtRest(value)));
    return stripSecrets(result.toJSON() as unknown as IIdentityProviderDocument);
  }

  async updateIDP(id: string, data: Partial<IIdentityProviderDocument>): Promise<IIdentityProviderDocument | null> {
    if (data.emailDomain) {
      data.emailDomain = data.emailDomain.toLowerCase();
    }

    // findByIdAndUpdate replaces a nested config object wholesale, and the admin API
    // never hands the secrets back out - so an ordinary edit round trip submits a config
    // with the secret fields missing. Carry the stored values forward instead of wiping
    // the IdP's key material; a caller that genuinely wants to replace one sends it.
    //
    // Deliberately the RAW ciphertext, not findByIdWithSecrets: decryptAtRest returns ''
    // when no configured key can read a value, so carrying the decrypted form would let a
    // single admin edit under a mis-rotated SECRET_ENCRYPTION_KEY overwrite recoverable
    // ciphertext with '' - turning a fixable key problem into a destroyed credential.
    // Encrypt submitted fields before carrying trusted stored ciphertext forward.
    let next = mapSecrets(data, value => encryptAtRest(value)) as Partial<IIdentityProviderDocument>;
    if (data.samlConfig || data.oktaConfig) {
      const stored = await this.model.findById(id).select(SECRET_SELECT);
      const current = stored ? (stored.toJSON() as unknown as IIdentityProviderDocument) : null;
      next = {
        ...next,
        ...(data.samlConfig
          ? {
              samlConfig: {
                ...data.samlConfig,
                decryptionPvk: next.samlConfig?.decryptionPvk || current?.samlConfig?.decryptionPvk,
                privateCert: next.samlConfig?.privateCert || current?.samlConfig?.privateCert,
              },
            }
          : {}),
        ...(data.oktaConfig
          ? {
              oktaConfig: {
                ...data.oktaConfig,
                // The secret is sent to whatever host the audience names, so the stored one
                // carries forward only while the audience is unchanged. '' reads downstream as
                // "not configured".
                clientSecret:
                  next.oktaConfig?.clientSecret ||
                  (isSameOktaAudience(data.oktaConfig.audience, current?.oktaConfig?.audience)
                    ? current?.oktaConfig?.clientSecret
                    : '') ||
                  '',
              },
            }
          : {}),
      };
    }

    const result = await this.model.findByIdAndUpdate(id, next, { returnDocument: 'after' });
    return result ? stripSecrets(result.toJSON() as unknown as IIdentityProviderDocument) : null;
  }

  async deleteIDP(id: string): Promise<boolean> {
    const result = await this.model.findByIdAndDelete(id);
    return !!result;
  }
}

export const IdentityProviderModel: Model<IIdentityProviderDocument> =
  (mongoose.models.IdentityProvider as unknown as Model<IIdentityProviderDocument>) ??
  model<IIdentityProviderDocument>('IdentityProvider', IdentityProviderSchema);

export const identityProviderRepository = new IdentityProviderRepository();
