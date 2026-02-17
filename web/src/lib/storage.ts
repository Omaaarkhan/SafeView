import { randomUUID } from "node:crypto";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getDownloadUrlTTLSeconds, getStorageEnv, getUploadUrlTTLSeconds } from "@/lib/env";

let client: S3Client | null = null;

function getClient(): S3Client {
  if (client) {
    return client;
  }

  const env = getStorageEnv();
  const forcePathStyle =
    env.endpoint.includes("localhost") ||
    env.endpoint.includes("127.0.0.1") ||
    env.endpoint.includes("minio");

  client = new S3Client({
    region: "auto",
    endpoint: env.endpoint,
    forcePathStyle,
    credentials: {
      accessKeyId: env.accessKeyId,
      secretAccessKey: env.secretAccessKey,
    },
  });

  return client;
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function buildUploadObjectKey(filename: string): string {
  const date = new Date().toISOString().slice(0, 10);
  const id = randomUUID();
  return `uploads/${date}/${id}-${sanitizeFilename(filename)}`;
}

export async function createUploadUrl(input: {
  objectKey: string;
  mimeType: string;
}): Promise<string> {
  const env = getStorageEnv();
  const command = new PutObjectCommand({
    Bucket: env.bucket,
    Key: input.objectKey,
    ContentType: input.mimeType,
  });

  return getSignedUrl(getClient(), command, {
    expiresIn: getUploadUrlTTLSeconds(),
  });
}

export async function createDownloadUrl(objectKey: string): Promise<string> {
  const env = getStorageEnv();
  const command = new GetObjectCommand({
    Bucket: env.bucket,
    Key: objectKey,
  });

  return getSignedUrl(getClient(), command, {
    expiresIn: getDownloadUrlTTLSeconds(),
  });
}
