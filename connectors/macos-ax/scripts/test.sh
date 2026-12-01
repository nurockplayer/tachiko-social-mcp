#!/bin/sh
set -eu

package=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
developer=$(xcode-select -p)
if [ "$developer" != /Library/Developer/CommandLineTools ]; then
    exec nice -n 15 swift test --package-path "$package" "$@"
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

SWIFTPM_CUSTOM_LIBS_DIR="$scratch" nice -n 15 swift test --package-path "$package" \
    --build-system native --jobs 1 --disable-xctest --no-parallel \
    -Xswiftc "-F$frameworks" -Xlinker "-F$frameworks" \
    -Xlinker -rpath -Xlinker "$frameworks" "$@"
