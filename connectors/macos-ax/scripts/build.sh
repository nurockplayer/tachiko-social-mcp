#!/bin/sh
set -eu

package=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
developer=$(xcode-select -p)

# A fixed certificate keeps the macOS permissions valid across rebuilds; see signing-identity.sh.
sign() {
    identity="axbridge local signing"
    if security find-certificate -c "$identity" >/dev/null 2>&1; then
        codesign --force --sign "$identity" --identifier local.tachiko-social.axbridge \
            "$package/.build/release/axbridge"
    else
        echo "Ad-hoc signed: permissions must be granted again. Run signing-identity.sh to avoid this." >&2
    fi
}

if [ "$developer" != /Library/Developer/CommandLineTools ]; then
    nice -n 15 swift build -c release --package-path "$package" "$@"
    sign
    exit
fi

pm="$developer/usr/lib/swift/pm"
frameworks="$developer/Library/Developer/Frameworks"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir -p "$scratch/ManifestAPI/PackageDescription.swiftmodule"
ln -s "$pm/ManifestAPI/libPackageDescription.dylib" "$scratch/ManifestAPI/"
ln -s "$pm/PluginAPI" "$scratch/PluginAPI"
for interface in "$pm"/ManifestAPI/PackageDescription.swiftmodule/*-apple-macos.swiftinterface; do
    ln -s "$interface" "$scratch/ManifestAPI/PackageDescription.swiftmodule/"
done

SWIFTPM_CUSTOM_LIBS_DIR="$scratch" nice -n 15 swift build -c release --package-path "$package" \
    --build-system native --jobs 1 \
    -Xswiftc "-F$frameworks" -Xlinker "-F$frameworks" \
    -Xlinker -rpath -Xlinker "$frameworks" "$@"
sign
