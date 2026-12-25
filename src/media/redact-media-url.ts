interface LoggedRequest {
  url?: string;
  query?: unknown;
}

/** Request log serializer: a signed media link grants access, so log it without its query. */
export function redactMediaUrl<T extends LoggedRequest>(req: T): T {
  if (req.url && /\/media\//i.test(req.url)) {
    req.url = req.url.split('?')[0];
    req.query = undefined;
  }
  return req;
}
