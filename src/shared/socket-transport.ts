/**
 * OIL — MCP transport over a local socket
 *
 * The same newline-delimited JSON-RPC framing as stdio, carried over the
 * connection a shared-mode stub opens to the daemon. Unlike the SDK's stdio
 * transport this one reports the peer going away, which is how the daemon
 * learns that a session has ended.
 */

import type { Socket } from "node:net";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

export class SocketServerTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private readonly buffer = new ReadBuffer();
  private started = false;
  private closed = false;

  /**
   * @param initial bytes already read past the handshake — the stub may send
   *   its first MCP message in the same chunk as its handshake reply.
   */
  constructor(
    private readonly socket: Socket,
    private readonly initial: Buffer = Buffer.alloc(0),
  ) {}

  async start(): Promise<void> {
    if (this.started) throw new Error("SocketServerTransport already started");
    this.started = true;
    this.socket.on("data", this.onData);
    this.socket.on("error", this.onError);
    this.socket.on("close", this.onClose);
    if (this.initial.length > 0) this.onData(this.initial);
    this.socket.resume();
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed || this.socket.destroyed || !this.socket.writable) {
        reject(new Error("Session connection is closed"));
        return;
      }
      this.socket.write(serializeMessage(message), (err) => (err ? reject(err) : resolve()));
    });
  }

  async close(): Promise<void> {
    if (!this.socket.destroyed) this.socket.end();
    this.onClose();
  }

  private readonly onData = (chunk: Buffer): void => {
    if (this.closed) return;
    try {
      this.buffer.append(chunk);
    } catch (err) {
      // An oversized frame cannot be resynchronized; drop this session only.
      // Thrown from a socket listener, it would take down every session.
      this.onerror?.(err as Error);
      this.socket.destroy();
      this.onClose();
      return;
    }
    for (;;) {
      let message: JSONRPCMessage | null;
      try {
        message = this.buffer.readMessage();
      } catch (err) {
        // The bad line is already consumed; report it and keep reading.
        this.onerror?.(err as Error);
        continue;
      }
      if (message === null) return;
      this.onmessage?.(message);
    }
  };

  private readonly onError = (err: Error): void => {
    this.onerror?.(err);
  };

  private readonly onClose = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.socket.off("data", this.onData);
    this.buffer.clear();
    this.onclose?.();
  };
}
