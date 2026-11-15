import { Router, Response } from "express";
import crypto from "crypto";
import { AuthenticatedRequest, requireAuth } from "../middleware/auth";
import { epicError } from "../middleware/error";
import { CloudStorageRepository } from "../../../infrastructure/persistence/CloudStorageRepository";

export const cloudstorageRouter = Router();
const files = new CloudStorageRepository();

const requireOwnAccount = (
  req: AuthenticatedRequest,
  res: Response
): boolean => {
  if (req.params.accountId === req.account?.accountId) return true;
  epicError(
    res,
    403,
    "errors.com.epicgames.common.auth_required",
    "You can only access your own cloud storage.",
    1032
  );
  return false;
};

const describeFile = (file: {
  filename: string;
  data: Buffer;
  uploadedAt: Date;
}) => ({
  uniqueFilename: file.filename,
  filename: file.filename,
  hash: crypto.createHash("sha1").update(file.data).digest("hex"),
  hash256: crypto.createHash("sha256").update(file.data).digest("hex"),
  length: file.data.length,
  contentType: "application/octet-stream",
  uploaded: file.uploadedAt.toISOString(),
  storageType: "S3",
  storageIds: {},
  doNotCache: true,
});

cloudstorageRouter.get(
  "/fortnite/api/cloudstorage/system",
  (_req, res) => {
    res.json([]);
  }
);

cloudstorageRouter.get(
  "/fortnite/api/cloudstorage/system/:filename",
  (_req, res) => {
    const content = "";
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", String(Buffer.byteLength(content)));
    res.send(content);
  }
);

cloudstorageRouter.get(
  "/fortnite/api/cloudstorage/user/:accountId",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!requireOwnAccount(req, res)) return;
    try {
      const accountFiles = await files.list(req.params.accountId);
      res.json(
        accountFiles.map((file) => ({
          ...describeFile(file),
          accountId: req.params.accountId,
        }))
      );
    } catch (error) {
      console.error("[cloudstorage] failed to list account files", error);
      epicError(
        res,
        500,
        "errors.com.epicgames.cloudstorage.internal_error",
        "Failed to read cloud storage files.",
        -1
      );
    }
  }
);

cloudstorageRouter.get(
  "/fortnite/api/cloudstorage/user/:accountId/:filename",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!requireOwnAccount(req, res)) return;
    try {
      const file = await files.load(req.params.accountId, req.params.filename);
      if (!file) {
        if (req.params.filename.toLowerCase() === "clientsettings.sav") {
          res.setHeader("Content-Type", "application/octet-stream");
          return res.status(200).end();
        }
        return res.status(404).end();
      }
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Length", String(file.data.length));
      res.send(file.data);
    } catch (error) {
      console.error("[cloudstorage] failed to read account file", error);
      epicError(
        res,
        500,
        "errors.com.epicgames.cloudstorage.internal_error",
        "Failed to read cloud storage file.",
        -1
      );
    }
  }
);

cloudstorageRouter.put(
  "/fortnite/api/cloudstorage/user/:accountId/:filename",
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (!requireOwnAccount(req, res)) return;
    if (!Buffer.isBuffer(req.body)) {
      return epicError(
        res,
        400,
        "errors.com.epicgames.cloudstorage.invalid_file",
        "Cloud storage uploads must use application/octet-stream.",
        -1
      );
    }
    try {
      await files.save(req.params.accountId, req.params.filename, req.body);
      console.log(
        `[cloudstorage] saved | acc=${req.params.accountId} | file=${req.params.filename} | bytes=${req.body.length}`
      );
      res.status(204).end();
    } catch (error) {
      console.error("[cloudstorage] failed to save account file", error);
      epicError(
        res,
        500,
        "errors.com.epicgames.cloudstorage.internal_error",
        "Failed to save cloud storage file.",
        -1
      );
    }
  }
);
