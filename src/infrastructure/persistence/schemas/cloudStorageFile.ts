import { Schema, model } from "mongoose";

export interface CloudStorageFileDocument {
  accountId: string;
  filename: string;
  data: Buffer;
  uploadedAt: Date;
}

const cloudStorageFileSchema = new Schema<CloudStorageFileDocument>(
  {
    accountId: { type: String, required: true, index: true },
    filename: { type: String, required: true },
    data: { type: Buffer, required: true },
    uploadedAt: { type: Date, default: () => new Date() },
  },
  { collection: "cloud_storage_files" }
);

cloudStorageFileSchema.index({ accountId: 1, filename: 1 }, { unique: true });

export const CloudStorageFileModel = model<CloudStorageFileDocument>(
  "CloudStorageFile",
  cloudStorageFileSchema
);
