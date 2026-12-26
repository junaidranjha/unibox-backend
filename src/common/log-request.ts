interface LoggedRequest {
  url?: string;
  query?: unknown;
}

/**
 * Request log serializer. Queries hold the signatures of media links, Meta's verify token and what
 * people search for, so none of them is logged.
 */
export function withoutQuery<T extends LoggedRequest>(req: T): T {
  req.url = req.url?.split('?')[0];
  req.query = undefined;
  return req;
}
