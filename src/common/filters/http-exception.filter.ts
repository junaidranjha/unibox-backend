import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const clientStatus = middlewareClientErrorStatus(exception);
    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : (clientStatus ?? HttpStatus.INTERNAL_SERVER_ERROR);

    const payload =
      exception instanceof HttpException
        ? exception.getResponse()
        : {
            statusCode: status,
            message: clientStatus ? (exception as Error).message : 'Internal server error',
          };

    if (status >= 500) {
      this.logger.error(
        `${request.method} ${request.url.split('?')[0]} -> ${status}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    response.status(status).json(
      typeof payload === 'string'
        ? { statusCode: status, message: payload, path: request.url }
        : { ...(payload as object), path: request.url },
    );
  }
}

/**
 * 4xx status of an Express middleware error, such as 413 from the body parser. These are not
 * HttpExceptions; `expose` marks the ones whose message is safe to show to the client.
 */
function middlewareClientErrorStatus(exception: unknown): number | null {
  if (!(exception instanceof Error)) return null;
  const { status, expose } = exception as Error & { status?: unknown; expose?: unknown };
  return expose === true && typeof status === 'number' && status >= 400 && status < 500
    ? status
    : null;
}
