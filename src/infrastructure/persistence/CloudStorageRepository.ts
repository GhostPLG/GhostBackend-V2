import { CloudStorageFileModel } from "./schemas/cloudStorageFile";

export interface CloudStorageFile {
  filename: string;
  data: Buffer;
  uploadedAt: Date;
}

const toBuffer = (data: Buffer | { value: () => Uint8Array }): Buffer =>
  Buffer.isBuffer(data) ? data : Buffer.from(data.value());

export class CloudStorageRepository {
  async list(accountId: string): Promise<CloudStorageFile[]> {
    const records = await CloudStorageFileModel.find({ accountId })
      .sort({ filename: 1 })
      .lean();
    return records.map((record) => ({
      filename: record.filename,
      data: toBuffer(record.data),
      uploadedAt: record.uploadedAt,
    }));
  }

  async load(
    accountId: string,
    filename: string
  ): Promise<CloudStorageFile | null> {
    const record = await CloudStorageFileModel.findOne({
      accountId,
      filename,
    }).lean();
    if (!record) return null;
    return {
      filename: record.filename,
      data: toBuffer(record.data),
      uploadedAt: record.uploadedAt,
    };
  }

  async save(accountId: string, filename: string, data: Buffer): Promise<void> {
    await CloudStorageFileModel.findOneAndUpdate(
      { accountId, filename },
      { $set: { data, uploadedAt: new Date() } },
      { upsert: true }
    );
  }
}
