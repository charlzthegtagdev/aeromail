import type { Bindings } from '../env';

interface RoomClient {
  userId?: string;
}

/**
 * One Durable Object per user. Holds hibernatable WebSocket connections for
 * real-time mail updates and pushes small JSON events to every open tab.
 */
export class MailboxRoom implements DurableObject {
  private ctx: DurableObjectState;
  private env: Bindings;

  constructor(ctx: DurableObjectState, env: Bindings) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const upgrade = request.headers.get('Upgrade');

    if (url.pathname === '/notify' || url.pathname.endsWith('/notify')) {
      if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
      let payload: unknown = {};
      try {
        payload = await request.json();
      } catch {
        payload = { type: 'mail:updated' };
      }
      const data = JSON.stringify(payload);
      let delivered = 0;
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(data);
          delivered += 1;
        } catch {
          // Stale sockets are cleaned up by the runtime.
        }
      }
      return Response.json({ delivered });
    }

    if (upgrade?.toLowerCase() === 'websocket') {
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      this.ctx.acceptWebSocket(server);
      try {
        server.send(JSON.stringify({ type: 'hello', connections: this.ctx.getWebSockets().length, at: new Date().toISOString() }));
      } catch {
        // Ignore send failures on a closing socket.
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === '/presence' || url.pathname.endsWith('/presence')) {
      return Response.json({ connections: this.ctx.getWebSockets().length });
    }

    return new Response('Not found', { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const text = typeof message === 'string' ? message : '';
    if (text === 'ping') {
      try {
        ws.send(JSON.stringify({ type: 'pong', at: new Date().toISOString() }));
      } catch {
        // Socket already closing.
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, reason || 'closed');
    } catch {
      // Already closed.
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, 'socket error');
    } catch {
      // Already closed.
    }
  }
}

/** Best-effort push to a user's open tabs. Never throws. */
export async function notifyUser(env: Bindings, userId: string, payload: Record<string, unknown>): Promise<void> {
  if (!env.MAILBOX_ROOM) return;
  try {
    const stub = env.MAILBOX_ROOM.get(env.MAILBOX_ROOM.idFromName(userId));
    await stub.fetch('https://mailbox.internal/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, at: new Date().toISOString() }),
    });
  } catch (err) {
    // Real-time is an enhancement; never fail the mail operation because of it.
    console.warn('realtime notify failed', err);
  }
}
