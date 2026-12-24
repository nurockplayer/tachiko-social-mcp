#!/bin/sh
# Create the local certificate that build.sh signs axbridge with, so macOS permissions
# survive rebuilds. The key stays in the login keychain and cannot be exported.
# codesign accepts a self-signed certificate that is not trusted, so this changes no trust settings.
set -eu

name="axbridge local signing"
if security find-certificate -c "$name" >/dev/null 2>&1; then
    echo "\"$name\" already exists"
    exit 0
fi

umask 077
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cat > "$scratch/config" <<CONFIG
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $name
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CONFIG
/usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 -config "$scratch/config" \
    -keyout "$scratch/key.pem" -out "$scratch/cert.pem" 2>/dev/null
password=$(/usr/bin/openssl rand -hex 16)
export password
/usr/bin/openssl pkcs12 -export -name "$name" -inkey "$scratch/key.pem" -in "$scratch/cert.pem" \
    -out "$scratch/identity.p12" -passout env:password
security import "$scratch/identity.p12" -f pkcs12 -P "$password" -x -T /usr/bin/codesign
echo "Created \"$name\""
