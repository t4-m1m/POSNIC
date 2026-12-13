# SamarinaPOS Companion — Mobile App

This directory contains the standalone, phone-first Companion application served at `/mobile/`.

## Architecture

- `index.html`: new mobile application shell, navigation, tool sheet, screen markup and Lucide icon entry point.
- `mobile.css`: independent responsive design system; safe-area layout, compact touch targets and mobile form sizing.
- `app.js`: application state, navigation, POS API client, screen rendering, action forms and camera lifecycle.
- `login.html`, `login.css`, `login.js`: independent credential / one-time QR pairing experience. Authentication remains against the existing POS user records.
- `sw.js`: versioned offline shell cache, including the Lucide icon runtime and ZXing browser decoder.
- `manifest.webmanifest`, `icon.svg`: installable PWA identity.

The old mobile page structure and its controller have been replaced. The app does not embed the desktop POS renderer or create a second sales database.

## POS integration

All requests use the existing authenticated `/api/samarina/v1` Companion API. Sessions are device-scoped, revocable and constrained to the user's authorized branch and license.

Mobile API additions:
- `GET /catalogue`: branch/license-scoped catalogue search and result count.
- `POST /basket/push`: validates selected items and queues them for the active PC cashier; it never charges a customer.
- `POST /print-jobs`: queues label-print requests for the PC printer.
- `GET /receiving/queue`: shows the current device's pending receiving entries.

Existing POS report controllers, ticket history, fitting-room events, receiving queue, product service and owner settings remain the source of truth. Financial reports are read-only on mobile.

## Camera

The scanner requests camera access only after a user gesture. It uses `BarcodeDetector` when supported and falls back to ZXing continuous video decoding using the already-open camera stream. Safari camera access requires HTTPS (or a browser-trusted secure context). The desktop starts a local HTTPS companion listener on the next port and issues a LAN certificate. On iPhone, first open the HTTP Companion login page, use **QR du PC → Télécharger le certificat HTTPS pour Safari**, install the downloaded profile in iOS Settings, and enable full trust under **Settings → General → About → Certificate Trust Settings**. Then scan a fresh HTTPS pairing QR from the PC. The scanner retains manual code entry if camera access is unavailable.

## Validation

The Windows workflow syntax step checks `frontend/mobile/app.js`, `login.js` and `sw.js` in addition to the API sources. Device camera behavior still requires a real iPhone/Safari test; CI cannot emulate the physical camera.
