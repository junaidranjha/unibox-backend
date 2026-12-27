import { Transform } from 'class-transformer';

/**
 * Checks a yes/no field as it was sent. Without this, `validation` in http-setup.ts first turns every text
 * into true, also "false". For fields where a wrong true agrees to something, costs money or gives access.
 */
export const AsSent = (): PropertyDecorator =>
  Transform(({ obj, key }: { obj: Record<string, unknown>; key: string }) => obj[key]);
