# ReWord by Reyad — Project Instructions & Architecture Guide

This document replaces the previous OntoLink (`knowledge.owl` and `.ontolink/`) setup with a single, lightweight Markdown reference containing all project requirements, architecture contracts, technical decisions, known risks, and engineering workflows.

---

## 1. Agent & Engineering Rules (Core Workflow)

1. **Inspect actual files first**: Read only the relevant files/sections before making edits; preserve user changes and the native stack of each platform.
2. **Preserve cross-platform cryptographic & sync parity**: Web PWA (`core.js`), Chrome Extension (`extension/crypto.js`), Cloudflare Worker (`worker/index.js`), and Android (`android/app/src/main/java/com/reword/app/crypto/CryptoEngine.kt` & `service/VaultMerger.kt`) share the exact same encryption and vault-merge wire formats. Never change one without updating and verifying the others.
3. **Zero-knowledge invariant**: Master passwords and plaintext credentials must **never** leave the client device or be sent to Cloudflare Workers/KV. Only encrypted blobs and SHA-256 sync IDs (`reword:v1:<syncId>`) are transmitted.
4. **Evidence-based verification**: Run the relevant tests/builds (`node`, extension tests, Gradle unit tests/APK build) after code edits and report only directly observed outcomes—never invent test passes, hashes, or deployment receipts.
5. **Keep context lean**: Do not duplicate large specs or logs in prompts; reference exact file paths (`README.md`, `ANDROID_AUTOFILL_PLAN.md`, etc.).

---

## 2. Project Overview & Platform Stack

**ReWord by Reyad** is an open-source, offline-first, zero-knowledge password manager suite developed by Mohamed Reyad (`@reyad-dev`).

- **Web PWA (Root)**: `index.html`, `core.js`, `ui.js`, `style.css`, `sw.js`, `manifest.json` — offline-capable web client hosted on Cloudflare Pages using IndexedDB (`reword` DB, `kv` store) and Web Crypto API.
- **Sync Backend (`worker/`)**: `worker/index.js`, `wrangler.toml` — Cloudflare Worker + KV storing encrypted vault blobs (`/vault` GET/POST with timestamp conflict detection and 1-year TTL).
- **Chrome Extension (`extension/`, Manifest V3)**: `manifest.json`, `background.js`, `content.js`, `content.css`, `crypto.js`, `popup.html`, `popup.js`, `popup.css`, and tests in `extension/tests/`.
- **Android Native App (`android/`, Kotlin + Jetpack Compose)**:
  - Min SDK `26` (Android 8.0 Oreo), Target/Compile SDK `35` (Android 15), Java 17, Gradle + Compose BOM `2024.10.00`.
  - Key packages under `android/app/src/main/java/com/reword/app/`:
    - `crypto/`: `CryptoEngine.kt`, `KeystoreHelper.kt`, `SecureStorage.kt`
    - `model/`: `VaultModels.kt`
    - `network/`: `SyncRepository.kt`, `AppUpdateRepository.kt`
    - `service/`: `ReWordAutofillService.kt`, `AutofillAuthActivity.kt`, `AutofillResponses.kt`, `AutofillSiteMatcher.kt`, `CredentialFieldClassifier.kt`, `CredentialSaver.kt`, `VaultMerger.kt`
    - `ui/`: `screens/` (`ConnectScreen.kt`, `VaultScreen.kt`, `SettingsScreen.kt`), `components/` (`AppUpdates.kt`, `CommonComponents.kt`, `SiteComponents.kt`), `theme/` (`Color.kt`, `Theme.kt`, `Type.kt`)

---

## 3. Core Requirements & Domain Contracts

### 3.1 Security & Cryptography Contract (Web / Extension / Android)
- **Cipher**: `AES-256-GCM` authenticated encryption with per-encryption random `salt` (32 bytes) and `iv` (12 bytes on Web/Extension/Android).
- **Key Derivation**: `PBKDF2` with `HMAC-SHA256`, `310,000` iterations, 256-bit AES key.
- **Sync ID Hashing**: `SHA-256("reword:v1:" + syncId)` producing a 64-character lowercase hex string.
- **Zero-Knowledge Sync (`worker/index.js`)**:
  - `GET /vault?id=<sha256hex>`: validates 64-char ID and `env.VAULTS` KV binding, returns stored JSON blob `{ data, ts }`.
  - `POST /vault`: accepts `{ id, data, ts }`, rejects stale writes (`ts <= existing.ts`) with HTTP `409` conflict, stores with `expirationTtl: 31536000`.
  - Health check: `GET /`.
- **Vault Merge Contract (`mergeVaults` in `core.js`, `extension/crypto.js`, `VaultMerger.kt`)**:
  - Merges remote into local without silently dropping entries that another copy lacks.
  - Deletions are tracked explicitly via tombstones in `vault.deleted` (`"siteId"` or `"siteId/accountId"` -> timestamp), keeping the latest `Math.max` timestamp.

### 3.2 Vault Features & Data Portability
- **Master Password & Vault Lock**: User sets a master password; manual/inactivity vault lock clears the in-memory master password (`MP`). Changing the master password re-encrypts all stored data. Full vault reset wipes local data back to initial state.
- **Websites & Accounts**: Websites group multiple accounts (`username`, `password`, `notes`, timestamps) with real-time search by site name, URL, or username.
- **Favicon Fetching**: Uses Google Favicon API (`https://www.google.com/s2/favicons?domain=...&sz=128`), falling back gracefully offline or to monogram avatars.
- **Import / Export**:
  - Encrypted `.reword` / `.json` vault backup export & import.
  - Browser CSV import (Chrome, Edge, Firefox, Safari, Bitwarden, generic CSV) with column auto-detection and duplicate avoidance.
  - Styled XLSX (OpenXML) and standard CSV export.

### 3.3 Android Native App Contracts (`android/`)
- **System-Wide Autofill (`ReWordAutofillService`)**:
  - Uses `android.service.autofill.AutofillService` (`BIND_AUTOFILL_SERVICE`) to parse `AssistStructure` and strictly classify login fields (`CredentialFieldClassifier.kt`)—must **not** trigger in chat/message, search, or comment inputs.
  - Matches candidate credentials by package/domain (`AutofillSiteMatcher.kt`) and supports saving new/updated credentials (`CredentialSaver.kt`).
- **Biometric & Hardware Keystore (`BiometricPrompt` + `KeystoreHelper`)**:
  - Protects decryption keys via hardware-backed `AndroidKeyStore`; prompts fingerprint/face verification (`AutofillAuthActivity`), with master password fallback.
- **Arabic Typography (`req-arabic-font`)**:
  - Local variable Cairo font bundled in `android/app/src/main/res/font/cairo.ttf` and applied across Material 3 `Typography`.
- **Forced RTL Layout with Bilingual Handling (`req-arabic-rtl`)**:
  - Global `CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Rtl)` across screens, with explicit LTR wrappers for URLs, usernames, emails, and passwords.
- **Status Bar & System Window Insets (`req-safe-area`)**:
  - Edge-to-edge layout (`WindowCompat.setDecorFitsSystemWindows(window, false)`) with `statusBarsPadding()` and `navigationBarsPadding()` so content never overlaps system bars.
- **In-App Update Checks (`AppUpdateRepository.kt` / `AppUpdates.kt`)**:
  - Checks GitHub releases for newer Android APKs (available since `v1.4.0`).

### 3.4 Chrome Extension Contracts (`extension/`)
- **Manifest V3**: Service worker (`background.js`), popup (`popup.html` / `popup.js`), shared crypto/merge (`crypto.js`), and all-frames content script (`content.js` / `content.css`).
- **Autofill Shield & Badge Lifecycle (`req-extension-badge-fix`)**:
  - Restrict autofill shields to real login/credential fields only.
  - Multi-layer visibility check (`isFieldVisible()`) validating geometry, viewport bounds, `checkVisibility`, ancestor opacity/pointer-events/modals, and `elementFromPoint` hit-testing.
  - Immediately destroy badges (`clearAllBadges()`) on form `submit`, login/submit button `click`, `Enter` key on credential inputs, and SPA navigation (`popstate` / `hashchange`).
  - Purge orphan `.reword-autofill-btn` DOM nodes via `cleanDeadBadges()` on `MutationObserver` callbacks and periodic checks.

---

## 4. Architectural Decisions & Rationale

1. **Local-First & Zero-Knowledge Storage**: Passwords are always encrypted client-side before local persistence or optional Cloudflare KV sync (`core.js`, `extension/crypto.js`, `CryptoEngine.kt`).
2. **AES-256-GCM + Per-Record Random Salt & IV**: Authenticated encryption prevents tampering and ensures identical plaintexts produce distinct ciphertexts.
3. **Google Favicon API (`https://www.google.com/s2/favicons`)**: Simple icon resolution with no API key required and graceful offline/monogram fallback.
4. **Tombstone-Based Vault Merge (`VaultMerger` / `mergeVaults`)**: Prevents accidental credential loss during multi-device sync by preserving records unless explicitly deleted in `vault.deleted`.
5. **Local Cairo Font + Forced RTL + Safe Window Insets (Android)**: Ensures crisp Arabic UI without external font network dependencies while keeping technical strings LTR and avoiding status bar overlap.
6. **Multi-Layer Extension Badge Cleanup**: Prevents stale autofill shields from lingering over SPA transitions or hidden inputs.

---

## 5. Known Risks & Open Recommendations

### Active / Cross-Platform Risks & Considerations
1. **Master Key Held in Session Memory**: While unlocked, the master password/key remains in memory for session operations. Mitigated by manual lock and inactivity auto-lock timers; avoid unnecessary copies in memory or logs.
2. **Clipboard Persistence**: Copied passwords may remain in the system clipboard until overwritten unless cleared by an auto-clear timer or OS policy.
3. **PBKDF2 Synchronous / Main-Thread Cost**: 310,000 PBKDF2-SHA256 iterations are intentionally expensive; keep key derivation off blocking UI paths (use async Web Crypto / background coroutines).
4. **Tombstone Growth Over Time**: `vault.deleted` grows monotonically with deleted entries; avoid pruning tombstones prematurely while offline devices may still sync old states.
5. **Open Improvement Ideas**:
   - Evaluate Argon2id (memory-hard KDF) if cross-platform native/WASM support is desired without breaking existing vaults.
   - Optional privacy-preserving HIBP k-anonymity breach check.

---

## 6. Historical Context: Legacy Electron Baseline (`ReWord 3 - export`)

> **Note:** The current repository is the **Web PWA + Cloudflare Worker + Chrome Extension + Android** suite. The entries below are preserved from the original project ontology (`ReWord 3 - export`, pre-migration Electron 28 desktop baseline) for historical traceability:
- **Legacy Stack**: Electron 28, Node.js, `electron-store`, ExcelJS, `electron-packager` targeting `win32/x64` (`main.js`, `preload.js`, `database.js`, `encryption.js`, `renderer/`).
- **Legacy Security Architecture**: Sandboxed renderer (`sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`) communicating strictly through a 20-channel `contextBridge` (`window.electronAPI`).
- **Legacy Crypto Wire Format**: AES-256-GCM with PBKDF2-SHA256 (100k iterations), `base64(salt[32] || iv[16] || tag[16] || ciphertext)`, master hash via PBKDF2-SHA512 (100k iterations).
- **Legacy Risks Tracked**: Hardcoded `electron-store` key (`'reword-secure-key-2026'`), synchronous `pbkdf2Sync` on main process, no clipboard auto-clear, and in-memory `masterPassword` retention.

---

## 7. Build, Test & Deployment Runbook

### Web PWA & Cloudflare Pages / Worker
- **Deploy Pages**: Automatically deployed on push to `main` via `.github/workflows/deploy.yml` (`pages deploy . --project-name=reword-app`), or manually via `npx wrangler pages deploy . --project-name=reword-vault`.
- **Deploy Sync Worker**: Configure `KV` namespace binding `VAULTS` in `wrangler.toml` and deploy `worker/index.js` via `npx wrangler deploy`.

### Chrome Extension (`extension/`)
- **Automated Checks**:
  - `node extension/tests/autofill.test.cjs`
  - `node extension/tests/browser-check.cjs`
  - `node extension/tests/credential-storage.browser.cjs`
- **Manual Load**: Load unpacked `extension/` directory in `chrome://extensions/`.

### Android App (`android/`)
- **Unit Tests & Lint & Debug APK**:
  ```bash
  cd android
  ./gradlew testDebugUnitTest assembleDebug lintDebug --no-daemon
  ```
  (On Windows PowerShell: `.\gradlew.bat testDebugUnitTest assembleDebug lintDebug --no-daemon`)
- **CI Workflow**: `.github/workflows/build-apk.yml` runs unit tests, lint, and builds `ReWord-v<versionName>.apk` plus the side-by-side autofill test APK (`-I tools/autofill-test.init.gradle`) on pushes to `main` touching `android/**`.
