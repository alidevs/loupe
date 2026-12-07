#!/bin/sh
# Generates a CA and a server certificate it signs on every container start, then hands over to the stock entrypoint.
# The server certificate stays within macOS's limit for TLS server certificates (825 days), so verify-ca and verify-full
# can be tried locally with /var/lib/postgresql-ssl/ca.crt as the CA file.
set -e
dir=/var/lib/postgresql-ssl
mkdir -p "$dir"
openssl req -new -x509 -days 3650 -nodes -newkey rsa:2048 -subj "/CN=Loupe dev CA" -keyout "$dir/ca.key" -out "$dir/ca.crt" 2>/dev/null
printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > "$dir/ext"
openssl req -new -nodes -newkey rsa:2048 -subj "/CN=localhost" -keyout "$dir/server.key" -out "$dir/server.csr" 2>/dev/null
openssl x509 -req -days 397 -in "$dir/server.csr" -CA "$dir/ca.crt" -CAkey "$dir/ca.key" -CAcreateserial -extfile "$dir/ext" -out "$dir/server.crt" 2>/dev/null
chown postgres:postgres "$dir/server.key" "$dir/server.crt"
chmod 600 "$dir/server.key" "$dir/ca.key"
exec docker-entrypoint.sh "$@"
