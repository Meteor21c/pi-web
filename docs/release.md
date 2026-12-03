# MeteorAgent Release Checklist

MeteorAgent releases ship through the download site and GitHub Releases. Web releases contain a cross-platform npm tarball and separate Windows and macOS launchers. Desktop releases provide standalone installers with the runtime included.

## 1. Preflight

Run from a clean release branch:

```bash
git status --short --branch
git log --oneline --decorate -5
gh auth status
node -e "const p=require('./package.json'); console.log(p.version, p.engines.node)"
npm test
npx tsc --noEmit
npm run lint
npm audit --omit=dev --registry=https://registry.npmjs.org/
```

The source tree must be clean. Release builds are the explicit exception to the normal rule against running `next build` during development.

## 2. Build the customer artifacts

The private companion workspace `meteoragent-brand` performs an isolated locked build, verifies the tarball, and creates the update manifest:

```bash
cd ../meteoragent-brand
bash build.sh
bash scripts/make-launchers.sh
```

Use the exact `release.*` and `launchers.*` directories printed by those commands:

```bash
RELEASE_DIR=/absolute/release.directory \
LAUNCHER_DIR=/absolute/launchers.directory \
bash scripts/assemble-customer-release.sh
```

The final `customer-release.<version>.*` directory must contain only:

- `meteor21c-webagent-<version>.tgz`
- `MeteorAgent-launcher-Windows.zip`
- `MeteorAgent-launcher-macOS.zip`
- `latest.json`
- `source.json`
- `README-client.txt`
- `SHA256SUMS`

The `.tgz` is portable. The Windows archive exposes the `【点我启动】MeteorAgent.bat` entrypoint and the guide, with its install scripts and icon under `launcher-files/`. Successful startup creates a branded desktop shortcut. macOS uses an app bundle and an ICNS icon. Both launchers support x64 and ARM64 through the customer's installed Node.js runtime.

### Desktop installers

Build both platform installers from the same verified customer release.

```bash
bash desktop/package-macos.sh "$CUSTOMER_RELEASE_DIR"
bash desktop/package-windows.sh "$CUSTOMER_RELEASE_DIR"
python3 ../meteoragent-brand/scripts/desktop_manifest.py "$CUSTOMER_RELEASE_DIR" "$MAC_DMG" "$WINDOWS_SETUP" "$DESKTOP_MANIFEST"
```

Set `MAC_DMG` and `WINDOWS_SETUP` to the exact outputs printed by the packagers. Name the manifest `desktop-latest.json` for GitHub. When both packagers supply the native updater protocol marker alongside their output, the manifest generator declares `desktopUpdaterProtocol: 1`. Keep the full installers available for first installs, older clients, and update fallback.

A release can also offer smaller downloads from specific prior versions. Generate each patch from the exact verified installers for the same platform. For example, for a macOS update from 0.1.33:

```bash
node desktop/update-patch.cjs --from 0.1.33 --platform macos-arm64 \
  --base "$PREVIOUS_MAC_DMG" --target "$MAC_DMG" \
  --manifest "$DESKTOP_MANIFEST" --manifest-out "$PATCHED_DESKTOP_MANIFEST" \
  --output-dir "$(dirname "$PATCHED_DESKTOP_MANIFEST")"
```

Use the output manifest as the input for a second platform or another base version. The generator omits patches that would save less than 5% of the full download. Publish verified patch files alongside both complete installers at `/desktop/<target-version>/` before switching `/desktop/latest.json`. The combined download publisher accepts `METEOR_DESKTOP_MAC_DMG`, `METEOR_DESKTOP_WINDOWS_EXE`, and `METEOR_DESKTOP_MANIFEST`, and reads patch files from the selected manifest's directory.

Desktop clients with the updater download and verify the candidate in the app, wait for active conversations to finish, and restart after staging. The updater can use a patch when it has the exact verified base installer in its local cache. A fresh manual installation may need one full in-app update to populate that cache. Clients without the native updater continue to open the complete installation package. Test subsequent macOS and Windows updates with isolated installed copies and profiles, including target startup failure, rollback, and updates from paths containing spaces.

Starting with v0.1.6, a launcher/global-CLI installation also enables the in-app updater. MeteorAgent reads release notes and integrity metadata from `latest.json`, downloads the exact versioned tarball, verifies its declared size and SHA-256, creates a local rollback package, then replaces and restarts the service. Account credentials, sessions, plugin settings, project files, and browser drafts live outside the application package and are not replaced.

The lower-left account area also exposes **Restart Magent** for launcher-backed
production installs. This is a real local-service restart, not a browser-only
refresh: the independent restarter stops the launcher and Next.js process,
starts the same installed version, waits for `/api/relay-health`, and then the
page reloads itself. It refuses to start while an agent task is running and
does not delete accounts, sessions, plugins, project files, or drafts. A plain
development server intentionally shows the action as unavailable because it
does not have a safe launcher process to hand off to.

Versions older than v0.1.6 do not contain the independent updater and therefore require one final launcher/manual upgrade. Once v0.1.6 or newer is running, later releases can be accepted from the update dialog. Development servers and unsupported launch modes continue to offer the normal download link instead of attempting a privileged install.

## 3. Smoke test

Install the generated tarball into a fresh temporary npm prefix, run `webagent --help`, start it on a free loopback port, and verify `/api/relay-health` reports `MeteorAgent` and `ok`. Also verify both ZIP files with `unzip -t`.

Point `PI_CODING_AGENT_DIR` at an isolated data directory with a saved conversation large enough to trigger transport compression. On the installed production server, request `/api/sessions` and `/api/sessions/<id>` with both `Accept-Encoding: identity` and `curl --compressed`. Parse both responses as JSON and check that the fixture appears in the list and that its messages appear in the detail. When requesting gzip, verify the body parses after one gzip decode.

Windows launcher behavior cannot be fully executed on macOS; GitHub CI plus static PowerShell/BAT inspection is the minimum first-release check until a Windows runner is added.

## 4. Commit, tag, and push

Use the product-specific tag namespace so it cannot be confused with upstream tags:

```bash
git tag -a meteoragent-v<version> -m "MeteorAgent v<version>"
git push meteor ui/visual-refresh
git push meteor meteoragent-v<version>
```

### Beta prereleases

Use a SemVer prerelease suffix such as `0.1.17-beta` for GitHub Pre-releases.
Attach the versioned tarball and platform launchers to the prerelease, and do
not upload its `latest.json` to the stable `/webagent/latest.json` path. Stable
installations intentionally ignore prerelease versions. The current in-app
updater validates stable versions only, so beta builds do not discover beta or
stable updates automatically; beta testers must install later releases from
their versioned GitHub assets. Share those URLs directly with beta testers.

Stable release deployment updates `/webagent/latest.json`; this makes stable
clients discover a release in-app. Keep versioned tarballs immutable, publish
the GitHub Release first, then deploy the verified stable manifest and matching
artifacts to the download origin. Never place a beta manifest at the stable
update URL.

## 5. Publish

Create a GitHub Release in `Meteor21c/pi-web` and attach every file from the clean customer directory. For a desktop release also attach both installers and `desktop-latest.json`. Deploy the same files and the download page to `dl.meteor21c.fun`.

Do not publish the private brand/deployment repository: it contains infrastructure details. Never put customer credentials, API keys, SSH passwords, `.env` files, local caches, traces, or personal build paths in an artifact.

## 6. Final verification

Verify all of the following from an external network when possible:

```bash
gh release view meteoragent-v<version> --repo Meteor21c/pi-web
curl -fsS https://dl.meteor21c.fun/webagent/latest.json
curl -fI https://dl.meteor21c.fun/webagent/latest.tgz
curl -fI https://dl.meteor21c.fun/launcher/MeteorAgent-launcher-Windows.zip
curl -fI https://dl.meteor21c.fun/launcher/MeteorAgent-launcher-macOS.zip
```

The manifest SHA-256 must match both the download-server tarball and the GitHub Release asset. Keep the GitHub Release links as the fallback if the regional download path is unavailable.

After publishing, use an installed previous release to accept the update in the browser. Confirm that the page reconnects on its own, `/api/relay-health` reports the new version, and the account/session/plugin/project state remains present. Test with no active agent tasks: the updater deliberately refuses to restart while a task is running.
