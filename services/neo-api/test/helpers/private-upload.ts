import type { AppDatabase } from "../../src/shared/db";
import type { RuntimeEnv } from "../../src/shared/env";
import { createPrivateUpload, createUploadStorageFromEnv, privateUploadPath, type PrivateUploadPurpose } from "../../src/shared/uploads";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const PDF_BYTES = Buffer.from("%PDF-1.4\n", "ascii");

export async function createPrivateUploadPath(
  db: AppDatabase,
  env: RuntimeEnv,
  input: {
    orderId: string;
    ownerUserId: string;
    purpose: PrivateUploadPurpose;
    contentType?: string;
    fileName?: string;
  },
): Promise<string> {
  const contentType = input.contentType ?? (input.purpose === "payment_receipt" ? "application/pdf" : "image/png");
  const upload = await createPrivateUpload(db, createUploadStorageFromEnv(env), {
    file: {
      contentType,
      data: contentType === "application/pdf" ? PDF_BYTES : PNG_BYTES,
      fileName: input.fileName ?? (contentType === "application/pdf" ? "proof.pdf" : "evidence.png"),
    },
    orderId: input.orderId,
    ownerUserId: input.ownerUserId,
    purpose: input.purpose,
  });
  return privateUploadPath(upload);
}
