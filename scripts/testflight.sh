#!/usr/bin/env bash
# Send a new build of Carry to TestFlight from this Mac.
#
# Usage (from anywhere):   ./scripts/testflight.sh
#
# What it does:
#   1. Raises the build number by one (for example 35 -> 36) for the app and the widget.
#   2. Builds the App Store version (an "archive"), signed with team LT6V8SVBCX.
#   3. Uploads it to App Store Connect. It shows up in TestFlight after Apple processes it
#      (usually 10-30 minutes; Apple emails you).
#   4. Saves the new build number in git (a commit). It does not push.
# If anything fails, the build number goes back to what it was.
#
# Needs: Xcode signed in to your Apple ID (Xcode > Settings > Accounts).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PROJECT="$ROOT/ios-bloom/Carry.xcodeproj"
PBXPROJ="$PROJECT/project.pbxproj"
OUT="$ROOT/build"
TEAM="LT6V8SVBCX"

cd "$ROOT"

if ! git diff --quiet -- "$PBXPROJ"; then
  echo "The Xcode project file has unsaved changes in git. Commit them first, then run this again." >&2
  exit 1
fi

current=$(grep -o 'CURRENT_PROJECT_VERSION = [0-9]*;' "$PBXPROJ" | grep -o '[0-9]*' | sort -n | tail -1)
next=$((current + 1))
version=$(grep -o 'MARKETING_VERSION = [0-9.]*;' "$PBXPROJ" | grep -o '[0-9][0-9.]*' | sort -V | tail -1)

restore() {
  echo "Something went wrong, so the build number goes back to $current." >&2
  git checkout -- "$PBXPROJ"
}
trap restore ERR

echo "==> Carry $version: build $current -> $next"
sed -i '' "s/CURRENT_PROJECT_VERSION = [0-9]*;/CURRENT_PROJECT_VERSION = $next;/" "$PBXPROJ"

mkdir -p "$OUT"
ARCHIVE="$OUT/Carry-$next.xcarchive"
cat > "$OUT/ExportOptions.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>method</key><string>app-store-connect</string>
<key>destination</key><string>upload</string>
<key>teamID</key><string>$TEAM</string>
<key>signingStyle</key><string>automatic</string>
<key>manageAppVersionAndBuildNumber</key><false/>
</dict></plist>
EOF

echo "==> Building the App Store version (a few minutes). Log: build/archive-$next.log"
xcodebuild archive -project "$PROJECT" -scheme Carry -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$ARCHIVE" \
  -derivedDataPath "$OUT/dd-release" -allowProvisioningUpdates \
  > "$OUT/archive-$next.log" 2>&1 || { grep -E "error:" "$OUT/archive-$next.log" | sort -u | head -20 >&2; false; }

echo "==> Uploading to App Store Connect. Log: build/upload-$next.log"
xcodebuild -exportArchive -archivePath "$ARCHIVE" -exportOptionsPlist "$OUT/ExportOptions.plist" \
  -exportPath "$OUT/export-$next" -allowProvisioningUpdates \
  > "$OUT/upload-$next.log" 2>&1 || { grep -iE "error" "$OUT/upload-$next.log" | sort -u | head -20 >&2; false; }
grep -q "Upload succeeded" "$OUT/upload-$next.log" || { echo "Upload did not report success; see build/upload-$next.log" >&2; false; }

trap - ERR
git add "$PBXPROJ"
git commit -q -m "Build $next sent to TestFlight"
echo "==> Done. Carry $version ($next) is uploaded and processing; it appears in TestFlight soon."
echo "    The new build number is committed. Push it with: git push"
