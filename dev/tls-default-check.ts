// A new connection verifies the server's certificate (verify-full) unless the host is this Mac, where a dev database's
// self-signed certificate keeps the old default (prefer). src/lib/loopback.ts defaultSsl.
// Run: bun dev/tls-default-check.ts
import assert from "node:assert/strict";
import { defaultSsl } from "../src/lib/loopback";

for (const host of ["localhost", "LOCALHOST", "x.localhost", "127.0.0.1", "127.1.2.3", "::1", "[::1]"])
  assert.equal(defaultSsl(host), "prefer", host);
for (const host of ["db.example.test", "10.0.0.5", "", "notlocalhost.test", "localhost.example.test", "127.0.0.1.example.test"])
  assert.equal(defaultSsl(host), "verify-full", host);
console.log("tls-default-check: ok");
