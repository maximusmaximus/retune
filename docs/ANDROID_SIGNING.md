# Signing `retune-android.apk` for Production Releases

By default, GitHub Actions builds a debug-signed APK so forks and pull requests always succeed with zero secrets. To enable permanent release signing (so Android allows seamless in-place upgrades across releases):

## 1. Generate a keystore locally (never commit it!)
```bash
keytool -genkeypair -v -keystore retune-release.jks -alias retune \
  -keyalg RSA -keysize 2048 -validity 10000
```

## 2. Add the 4 GitHub repository secrets
```bash
# Base64-encode the keystore file:
#   macOS/Linux: base64 -w0 retune-release.jks
#   Windows pwsh: [Convert]::ToBase64String([IO.File]::ReadAllBytes("retune-release.jks"))

gh secret set ANDROID_KEYSTORE_BASE64 --repo maximusmaximus/retune
gh secret set ANDROID_KEYSTORE_PASSWORD --repo maximusmaximus/retune
gh secret set ANDROID_KEY_ALIAS --repo maximusmaximus/retune -b retune
gh secret set ANDROID_KEY_PASSWORD --repo maximusmaximus/retune
```

## 3. Cut a tagged release
```bash
git tag -a v1.2.1 -m "Signed Android release"
git push origin v1.2.1
```

The Release workflow automatically detects all 4 secrets, decodes the keystore into `$RUNNER_TEMP`, runs `gradle testDebugUnitTest assembleRelease`, verifies the signature with `apksigner verify --print-certs`, publishes `retune-android.apk`, and deletes the temp keystore in an `always()` cleanup step.
