// Hosts that are this Mac, and the TLS mode a new connection to a host starts with.
import type { SslMode } from "../data/api";

// *.localhost is loopback too (RFC 6761), so a dev database behind a name like db.localhost counts.
const LOOPBACK = /^(([^.]+\.)*localhost|127(\.\d{1,3}){3}|\[?::1\]?)$/i;

export const isLoopback = (host: string) => LOOPBACK.test(host);

/** A new connection verifies the server's certificate, except on this Mac, where a dev database's self-signed one cannot be verified. */
export const defaultSsl = (host: string): SslMode => (isLoopback(host) ? "prefer" : "verify-full");
