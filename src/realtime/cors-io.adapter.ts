import type { INestApplicationContext } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import type { Server, ServerOptions } from 'socket.io';

/** Limits browser socket connections to the same origins as HTTP CORS. */
export class CorsIoAdapter extends IoAdapter {
  constructor(
    app: INestApplicationContext,
    private readonly origins: string[],
  ) {
    super(app);
  }

  override createIOServer(port: number, options?: ServerOptions): Server {
    return super.createIOServer(port, {
      ...options,
      cors: { origin: this.origins, credentials: true },
      // CORS headers do not apply to the websocket transport, so check the origin here as well.
      // Non-browser clients send no Origin and still need a valid token.
      allowRequest: (req, callback) => {
        const { origin } = req.headers;
        callback(null, !origin || this.origins.includes(origin));
      },
    } as ServerOptions);
  }
}
