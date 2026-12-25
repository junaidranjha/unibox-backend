import { basename } from 'node:path';
import { STORED_MEDIA_PREFIX } from './media-url.service';

/** Filename of a stored media value, or null unless it names a file directly in the media dir. */
export function storedFilename(mediaUrl: string | null | undefined): string | null {
  if (!mediaUrl?.startsWith(STORED_MEDIA_PREFIX)) return null;
  const name = mediaUrl.slice(STORED_MEDIA_PREFIX.length);
  if (!name || name.startsWith('.') || /[\\\0]/.test(name) || basename(name) !== name) return null;
  return name;
}

/** A file name from outside, made safe to store, show and put in a header. */
export function cleanFileName(name: string | undefined): string | undefined {
  // eslint-disable-next-line no-control-regex
  const safe = name?.replace(/[\u0000-\u001f\u007f"\\/]/g, '_').slice(-200);
  // Cutting may split an emoji; half of one cannot be encoded.
  return safe?.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '') || undefined;
}
