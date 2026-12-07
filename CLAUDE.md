# Carry (rork-bloom)

## iOS Simulators
This app has its own simulators. Every iOS Simulator call must pass one of these as `device`:
- "Duo · Carry": `EE9240BB-C73A-48E5-A011-17558A1854C8`
- "Pro Max · Carry": `D7B290E1-AB02-4FC0-8015-05173CB2ADF3`

Never use another app's simulator.

## TestFlight
Run `./scripts/testflight.sh` to raise the build number, archive, upload to App Store Connect and commit the new number (it does not push).
