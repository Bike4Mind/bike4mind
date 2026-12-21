import { Schema } from 'mongoose';
import type { EmailWebVersionSnapshot } from '@bike4mind/common';

export const emailWebVersionSnapshotSchema = new Schema<EmailWebVersionSnapshot>(
  {
    subject: { type: String, required: true },
    htmlContent: { type: String, required: true },
    textContent: { type: String },
    preheader: { type: String },
    variables: { type: Map, of: String, default: {} },
    sentAt: { type: Date, required: true },
  },
  { _id: false }
);
