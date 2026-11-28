# Hostdeck for Android

The phone app: your servers with Run, Terminal and Files, plus your own computer through Hostdeck's phone access. Built with Flutter, [dartssh2](https://pub.dev/packages/dartssh2) and [xterm](https://pub.dev/packages/xterm).

## Develop

Requires Flutter 3.50 or newer and Java 17+.

```bash
cd mobile
flutter pub get
flutter run            # on a connected phone or an emulator
flutter test test/unit_test.dart
```

### Live tests against the desktop agent

`test/live_agent_test.dart` pairs with the real desktop agent and uses it for commands, a terminal, files, copying servers and the relay. Start the agent from the repository root first:

```bash
npm ci
node scripts/phone-harness.js /tmp/harness.json &
cd mobile && HOSTDECK_HARNESS=/tmp/harness.json flutter test test/live_agent_test.dart
```

### Screenshots

```bash
flutter test --update-goldens test/screens_test.dart   # writes test/goldens/*.png
```

## Release signing

Android only installs an update when it is signed with the same key as the installed app, so releases are signed with one long-lived key. The key and its passwords live in GitHub Actions secrets, never in this repository.

1. Create the key once and keep a copy of `hostdeck-release.jks` and its password somewhere safe. If it is lost, phones have to uninstall Hostdeck to install a newer version.

   ```bash
   keytool -genkeypair -keystore hostdeck-release.jks -storetype PKCS12 -alias hostdeck \
     -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=Hostdeck"
   base64 -w 0 hostdeck-release.jks > hostdeck-release.jks.base64
   ```

2. In the repository, open Settings → Secrets and variables → Actions and add:

   | Secret | Value |
   | --- | --- |
   | `ANDROID_KEYSTORE_BASE64` | the content of `hostdeck-release.jks.base64` |
   | `ANDROID_KEYSTORE_PASSWORD` | the keystore password |
   | `ANDROID_KEY_ALIAS` | `hostdeck` |
   | `ANDROID_KEY_PASSWORD` | the same password (PKCS12 keys share it) |

The Release workflow then adds `Hostdeck-<version>-android-arm64.apk` (almost every phone) and `Hostdeck-<version>-android-arm.apk` (older phones) to the GitHub release. Without the secrets the CI build still works, signed with a temporary key for testing.
