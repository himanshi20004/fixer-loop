const DEFAULT_MAX_BUFFER = 500;
const DEFAULT_HEARTBEAT_MS = 15000;

/**
 * Format a single SseEvent into wire format.
 * @param {import('../engine/types.js').SseEvent} event
 * @returns {string}
 */
function formatSse(event) {
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Create an SSE stream manager with a 500-event ring buffer,
 * Last-Event-ID replay, and 15s `: heartbeat` keepalive comments.
 *
 * @param {{ maxBuffer?: number, heartbeatMs?: number }} [opts]
 */
export function createRunEventStream(opts = {}) {
  const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER;
  const heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;

  /** @type {import('../engine/types.js').SseEvent[]} */
  const buffer = [];
  /** @type {Set<{ res: import('node:http').ServerResponse, timer: NodeJS.Timeout }>} */
  const clients = new Set();

  return {
    /**
     * Push an event into the ring buffer and broadcast to connected clients.
     * @param {import('../engine/types.js').SseEvent} event
     */
    push(event) {
      buffer.push(event);
      if (buffer.length > maxBuffer) {
        buffer.shift();
      }
      const wire = formatSse(event);
      for (const client of clients) {
        if (!client.res.writableEnded) {
          client.res.write(wire);
        }
      }
    },

    /**
     * Subscribe an HTTP response to this run's SSE stream.
     * Replays buffered events newer than Last-Event-ID.
     *
     * @param {import('node:http').IncomingMessage} req
     * @param {import('node:http').ServerResponse} res
     * @param {number} [lastEventIdOverride]
     */
    subscribe(req, res, lastEventIdOverride) {
      const headerId = req.headers['last-event-id'];
      const parsedHeader = typeof headerId === 'string' ? Number(headerId) : NaN;
      const lastId = Number.isFinite(lastEventIdOverride)
        ? lastEventIdOverride
        : Number.isFinite(parsedHeader)
          ? parsedHeader
          : 0;

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      for (const ev of buffer) {
        if (ev.id > lastId) {
          res.write(formatSse(ev));
        }
      }

      const timer = setInterval(() => {
        if (!res.writableEnded) {
          res.write(': heartbeat\n\n');
        }
      }, heartbeatMs);
      timer.unref?.();

      const client = { res, timer };
      clients.add(client);

      req.on('close', () => {
        clearInterval(timer);
        clients.delete(client);
      });
    },

    /**
     * Close all active SSE client connections (used on server shutdown).
     */
    closeAll() {
      for (const client of clients) {
        clearInterval(client.timer);
        if (!client.res.writableEnded) {
          client.res.end();
        }
      }
      clients.clear();
    },

    getBufferedEvents() {
      return [...buffer];
    },
  };
}
