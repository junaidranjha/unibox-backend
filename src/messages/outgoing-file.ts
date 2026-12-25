import { BadRequestException } from '@nestjs/common';
import { MessageType } from '@prisma/client';
import { cleanFileName } from 'src/media/stored-filename';
import type { MediaKind } from 'src/whatsapp/whatsapp.types';

/** The part of a multer file we use. */
export interface UploadedFile {
  buffer: Buffer;
  mimetype: string;
  originalname: string;
  size: number;
}

const MB = 1024 * 1024;
/** WhatsApp allows larger documents; this keeps uploads in memory reasonable. */
export const MAX_UPLOAD_BYTES = 16 * MB;
const MAX_IMAGE_BYTES = 5 * MB;

/** What the WhatsApp Cloud API accepts, which is the strictest of our providers. */
const KINDS: Record<string, MediaKind> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'video/mp4': 'video',
  'video/3gpp': 'video',
  'audio/aac': 'audio',
  'audio/mp4': 'audio',
  'audio/mpeg': 'audio',
  'audio/amr': 'audio',
  'audio/ogg': 'audio',
  'text/plain': 'document',
  'application/pdf': 'document',
  'application/msword': 'document',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
  'application/vnd.ms-excel': 'document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'document',
  'application/vnd.ms-powerpoint': 'document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'document',
};
const ALIASES: Record<string, string> = {
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/mp3': 'audio/mpeg',
  'image/jpg': 'image/jpeg',
};
export const MESSAGE_TYPES: Record<MediaKind, MessageType> = {
  image: MessageType.IMAGE,
  video: MessageType.VIDEO,
  audio: MessageType.AUDIO,
  document: MessageType.DOCUMENT,
};

export const kindOf = (mimeType: string): MediaKind => KINDS[mimeType] ?? 'document';

/** Check a file someone wants to send, and say plainly what is wrong with it. */
export function checkFile(file: UploadedFile | undefined): {
  kind: MediaKind;
  mimeType: string;
  fileName: string;
} {
  if (!file || file.size === 0) throw new BadRequestException('Choose a file to send');
  const declared = file.mimetype.split(';')[0].trim().toLowerCase();
  const mimeType = ALIASES[declared] ?? declared;
  const kind = KINDS[mimeType];
  if (!kind) {
    throw new BadRequestException(
      'WhatsApp does not accept this kind of file. Use a JPG or PNG photo, MP4 video, audio, PDF, text or Office file.',
    );
  }
  if (!looksLike(mimeType, file.buffer)) {
    throw new BadRequestException('This file is damaged or is not the type its name says');
  }
  if (kind === 'image' && file.size > MAX_IMAGE_BYTES) {
    throw new BadRequestException('Photos can be 5 MB at most');
  }
  if (file.size > MAX_UPLOAD_BYTES) throw new BadRequestException('Files can be 16 MB at most');
  return { kind, mimeType, fileName: cleanName(file.originalname) };
}

/** Compare the first bytes for types that have a fixed start. */
function looksLike(mimeType: string, data: Buffer): boolean {
  switch (mimeType) {
    case 'image/jpeg':
      return data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
    case 'image/png':
      return data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    case 'application/pdf':
      return data.subarray(0, 1024).includes('%PDF');
    case 'video/mp4':
    case 'audio/mp4':
      return data.subarray(4, 8).toString('latin1') === 'ftyp';
    default:
      return true;
  }
}

function cleanName(name: string): string {
  // Multer reads names as latin1, though browsers send UTF-8.
  const utf8 = Buffer.from(name, 'latin1').toString('utf8');
  return cleanFileName(utf8.includes('\ufffd') ? name : utf8) ?? 'file';
}
