import { Transform } from 'class-transformer';

/** Remove spaces around a text before it is validated, so "   " counts as empty. */
export const Trim = (): PropertyDecorator =>
  Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value));
