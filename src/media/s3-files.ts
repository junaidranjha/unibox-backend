import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import type { Readable } from 'node:stream';

const FOLDER = 'media/';

export interface OpenedFile {
  /** 200, 206, 304, 404 or 416. */
  status: number;
  headers: Record<string, string>;
  /** Only with 200 and 206. Must be read or destroyed, or its connection stays in use. */
  body?: Readable;
}

/** Chat files in a private S3 bucket. The region and access rights come from the environment. */
export class S3Files {
  private readonly client = new S3Client({
    // A viewer who pauses a video holds a connection, so allow many and drop the silent ones. The
    // browser asks for the rest again.
    requestHandler: { httpsAgent: { maxSockets: 200 }, connectionTimeout: 5000, socketTimeout: 60_000 },
  });

  constructor(private readonly bucket: string) {}

  async save(name: string, data: Buffer): Promise<void> {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: FOLDER + name, Body: data }),
    );
  }

  async read(name: string): Promise<Buffer> {
    const file = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: FOLDER + name }),
    );
    return Buffer.from(await file.Body!.transformToByteArray());
  }

  /** Open a file for a browser, with the Range and If-None-Match headers it sent. */
  async open(name: string, range?: string, ifNoneMatch?: string): Promise<OpenedFile> {
    try {
      const file = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: FOLDER + name,
          Range: range,
          IfNoneMatch: ifNoneMatch,
        }),
      );
      const headers = {
        'Accept-Ranges': 'bytes',
        'Content-Length': file.ContentLength?.toString(),
        'Content-Range': file.ContentRange,
        ETag: file.ETag,
        'Last-Modified': file.LastModified?.toUTCString(),
      };
      return {
        status: file.ContentRange ? 206 : 200,
        headers: Object.fromEntries(
          Object.entries(headers).filter((h): h is [string, string] => h[1] !== undefined),
        ),
        body: file.Body as Readable,
      };
    } catch (err) {
      const status = err instanceof S3ServiceException ? err.$metadata.httpStatusCode : undefined;
      if (status === 304 || status === 404 || status === 416) return { status, headers: {} };
      throw err;
    }
  }

  async remove(name: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: FOLDER + name }));
  }

  /** Throws if a file could not be deleted. */
  async removeStartingWith(start: string): Promise<number> {
    let count = 0;
    for (;;) {
      const page = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: FOLDER + start }),
      );
      const files = page.Contents ?? [];
      if (files.length === 0) return count;
      const { Errors: errors } = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: files.map((f) => ({ Key: f.Key! })), Quiet: true },
        }),
      );
      if (errors?.length) {
        throw new Error(`${errors.length} files not deleted from S3: ${errors[0].Message}`);
      }
      count += files.length;
    }
  }
}
