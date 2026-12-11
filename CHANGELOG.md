# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Tax exempt switch in the Order details sheet: turns off tax for every line, fee and shipping line on the order and saves WooCommerce's `is_vat_exempt` flag with it. Tax-exclusive stores only for now.

### Changed
- Typed product and variation search requires every typed word to match, in any order and in any of name, SKU, or barcode, short words included; pairs with the companion WCPOS plugin release.

## [2.0.7] - unreleased

### Fixed
- On a store with prices entered with tax, a line moved to another tax rate keeps its price when you change its quantity, merge or split it, or coupons are applied again (#4130).
- Merging or splitting a line from an order made outside the POS charges the right amount: a merged line no longer stays at one item's price, and a split no longer bills the whole line for each part (#4135).
- On an order made outside the POS that has a coupon, changing a line no longer takes the coupon off twice, and the cart shows the line's price before the coupon, so a quick discount starts from the right price (#4140, #4143).
- A product that is not taxed, on an order made outside the POS, no longer gains tax when you change its quantity, merge or split it (#4142).
- Pressing Confirm twice quickly on a refund no longer makes two refunds (#4155).
- On a store without Pro, a refund link opens the Orders screen's upgrade page instead of a refund form the store cannot use (#4155).
- A refund on an order shows the cashier's name instead of a user number, and the refund message shows the amount with its currency (#4155).
- On a store that allows decimal quantities, a refund accepts a decimal quantity, for example 0.5, and a line with a decimal quantity no longer shows its quantity rounded down (#4169).
- "In the drawer" no longer counts a refund as cash when it was made against a card payment taken outside the session, for example through the Store checkout tab or on an earlier day (#4160).
- A cashier who voids an order the store already has no longer gets a permission error in the Logs or a Health warning; the order is cancelled on the store as before (#4158).
- When the store did not answer a void and Try again then voids the payment, the till now confirms it, logs Payment voided, and plans the next payment over what is left (#4159).
- When Try again re-sends several payment changes and a later one fails, the ones the store already answered still take effect: a voided payment is confirmed and logged, and the next payment is planned over what is left (#4163).
- A cancelled cash payment, or a cash payment the store did not answer, no longer reads as a card or terminal payment in the Logs (#4154).
- A message from the store, for example that a coupon has expired, shows quotation marks instead of `&quot;` (#4156).
- On the web, searching a drop-down list with no matches shows its "No results" row instead of an empty box (#4157).
- A till in a browser tab that was hidden, for example next to wp-admin, checks its held carts as soon as the tab is shown again, so a held cart completed or cancelled on the store leaves the till straight away (#4151).
- The cart quantity keypad's opening animation on the web starts from the size of the box it grows from (#4153).

## [2.0.6] - unreleased

### Fixed
- When the session expires, each site asks for its login once instead of opening a prompt per request (#4081).
- Star LAN printers found by the iPad network scan are added and print through the Star SDK; a checked printer keeps its port when you choose "Use it anyway" (#4075).
- A till close the store refuses, or one tried offline, shows the store's own message (#4070).
- A payment's re-adoption fetches its own order rather than other walks' leftovers, and checkout readbacks recover from an expired token (#4063).
- On a tax-exclusive store, the receipt keeps its tax-exclusive amounts once the server's receipt data arrives (#4096).
- A card or other non-provider sale can be refunded as "record only", and is by default (#4050).
- Order writes are stamped with the store session's register, including after a drawer is carried to another register (#4104, #4110).
- The cashier sheet keeps its rows when a close is refused back at counting (#4060).
- Form fields, including the coupon amount, show the red invalid state and its accessible label on a form error (#4062, #4076).
- Sync: a corrective refresh keeps an answer recorded while it runs, and a pull's adoption is dated at its request (#4002, #4051).

### Changed
- Translations updated to version 2026.12.2 (#4048).
- A push to `main` now deploys a preview only; the hosted web app is published from the release run (#4114).

## [1.9.1] - 2026-05-19

### Changed
- Bumped the app, Template Studio, and versioned workspace packages to `1.9.1`.
- Updated translation version metadata for the 2026.5.12 and 2026.5.13 translation drops (#481, #492, #493).

### Fixed
- Restored themed navigation backgrounds on web after theme changes (#494).
- Kept 403 permission errors from incorrectly triggering token refresh handling (#491).
- Stabilized E2E route teardown and ignored route cleanup races during test shutdown (#488).
- Aligned the EAS build runtime with pnpm 11 requirements (#487).
- Added missing core i18n source strings and spelled out the common quantity label (#486).
- Preserved storage migration bookkeeping on clear-data retry failure and stabilized web storage migration reset behavior (#485).
- Sanitized product rows during store migration while preserving nullable product fields (#484).
- Preserved legacy role fallback during credential sanitization and forced the WordPress credentials v4 migration path (#483).
- Corrected WordPress credentials token type handling (#482).
- Fixed printer vendor tab interaction after the 1.9.0 printer flow changes (#480).

## [1.9.0] - 2026-05-15

### Added
- Redesigned printer setup flow with per-platform Add Printer dialogs for web, Electron, and native builds, including vendor-first selection, connection-type pickers, network scan, Bluetooth/USB device pickers, and clearer endpoint hints (#462, #463, #466).
- Full receipt raster print mode with diagnostic test-print support, raster assets, QR/barcode/image rendering, and native/Electron/web print-path parity (#406, #434, #437, #438, #439, #440, #449, #463).
- New `@wcpos/printer` package with ESC/POS encoding, thermal XML template rendering, Star printer column profiles, currency formatting, and printer transport support (#168, #172, #214).
- Multi-printer routing for receipt templates and app-side POS template switching (#184, #164).
- Template Studio as a full receipt-template development and print lab, including pipeline-parity redesign, code panel, scenario toggles, full-height stage, iframe/system print support, gallery previews, sample assets, and expanded randomizer coverage (#339, #351, #353, #355, #366, #374, #376, #377, #419).
- Browser-safe `@wcpos/receipt-renderer` package and logicless receipt renderer support for `<barcode>` plus per-line tax display fields (#335, #375).
- Expanded receipt data contract for refunds, transaction IDs, line tax labels, per-row metadata, status labels, payment state fields, printed timestamps, totals quantity/line count, structured store address fields, store tax IDs, and customer tax IDs (#368, #369, #371, #380, #386, #392, #418, #430, #436).
- POS refunds and payment-contract integration across checkout, refund destinations, cart/order displays, reports, and WebView/native payment messaging (#331, #333, #346, #348, #467).
- Redesigned order view modal with hero/rail layout, improved metadata, address formatting, and wider customer/address dialogs (#350, #357, #365, #410, #468).
- Coupon combobox search, coupon pills in cart totals, sequential discount setting support, and improved coupon page workflows (#159, #162, #174, #182).
- Hierarchical Select/Combobox primitives, multi-select support, category tree filtering, and a composable `TreeCombobox` (#238, #240, #246, #250).
- Optional product image column in the cart and expanded miscellaneous product fields for category, virtual, downloadable, and product-image workflows (#237, #268).
- Redesign of the connect/auth screen with stronger store/user sync, visible connection errors, restricted REST API handling, and outdated-plugin gating for the main app (#314, #321, #324).
- Printer discovery improvements including Electron mDNS discovery, native SDK stubs, native printer discovery wiring in Expo builds, vendor auto-detection, and first-printer empty states (#316, #317, #318, #326, #328).
- Store schema support for timezone, structured store tax IDs, and tax-based-on payload normalization (#370, #404, #345).
- Log retention cleanup that prunes entries older than 30 days on startup (#190).
- Stable E2E selector policy and local agent/review documentation for future release and review workflows (#344, #347, #414).

### Changed
- Bumped the app, Electron, web bundle, Template Studio, and versioned workspace packages to `1.9.0` (#475, wcpos/electron#226, wcpos/web-bundle#11).
- Rebuilt the checked-in web bundle so the distributed bundle reports `1.9.0` in Expo manifest/AppInfo and uses the latest generated assets (#475, wcpos/web-bundle#11).
- Migrated RxDB storage to v17 backends, aligned OPFS worker/RxDB versions, registered required FlexSearch pipeline support, and updated the storage migration path (#270, #285, #289, #389, #393).
- Reverted native storage from `expo-file-system` to `expo-sqlite` after storage compatibility work (#312).
- Updated dependency and supply-chain configuration including pnpm, Uniwind, Nitro modules, RN primitives, axios, lodash, PostCSS, dependency grouping, Dependabot settings, and pnpm 11 supply-chain rules (#176, #196, #198, #207, #272, #274, #276, #277, #283, #294, #309, #320, #336, #338, #343, #361, #387, #388, #433, #453, #454).
- Consolidated printing settings into a single tab, then redesigned POS Settings > Printing for the new printer workflow (#186, #464).
- Improved thermal printer profile handling with configurable columns, standard 42-column support, explicit diagnostic sizing, and clearer vendor-selected state (#405, #409, #452, #470).
- Expanded receipt/template i18n coverage, source-string product naming, translation version cadence, and short receipt-table labels (#364, #367, #372, #396, #403, #411, #415, #428, #432, #435, #459, #460).
- Cleaned up Template Studio paper sizing by deriving paper width from templates and making print/preview dimensions match real output (#373, #385, #425, #455, #456, #457).
- Split print platform behavior into platform modules instead of runtime `ipcRenderer` checks (#213).
- Improved CI and repository automation: optimized GitHub Actions, skipped unnecessary deploy/E2E paths, added daily submodule bumps, GitHub App token handling, and e2e screenshot cleanup (#204, #205, #218, #288, #315, #325, #327, #356).
- Added wiki submodule support and removed deprecated `.kb` content from the repo (#304, #306).
- Modernized radio group primitives and tightened React Native type definitions around `className` usage (#363, #458).

### Fixed
- WooCommerce parity for tax, rounding, coupon discounts, stacked-discount capping, sequential discounts, sale-price discount bases, inclusive discount decomposition, discount-tax calculation, float artifacts, decimal places, deleted items, and refund rounding (#221, #223, #226, #227, #232, #233, #243, #245, #254, #258, #265, #297, #308).
- Coupon and cart data issues including coupon discount line totals, nullable coupon deletion markers, coupon metadata schema validation, tax flash while coupons are active, sale-discount rows in cart totals, and net payment display for refunded orders (#170, #185, #187, #192, #197, #216, #252, #260).
- Receipt and refund rendering bugs including refund totals/date fields, refund label/sign handling, order-date object preservation, customer tax-ID labels, localized status labels, template i18n/barcode hints, hidden presentation hints, and receipt schema v1 contract regressions (#378, #382, #394, #395, #397, #401, #402, #413).
- Thermal print fidelity across Template Studio and real printers: centered text, image alignment reset, simulator sizing/indents, line spacing, row fidelity, line styles, heading centering, scaled text alignment, status preservation, raw TCP wait/ack/release behavior, and print-button release (#412, #416, #417, #420, #423, #424, #426, #427, #441, #442, #443, #444, #447, #448).
- iOS/native printer issues including Test Print support, XML parsing without DOMParser, network print Buffer crashes, and native socket teardown behavior (#354, #469, #471, #472).
- Printer UI issues including missing test button feedback/loading state, restored printer discovery entrypoint, unified print-dialog label, and web printer vendor selected state (#191, #465, #470, #473).
- Electron UI and printing regressions around dialog layout shift, coupon search, replication deduplication, logging depth, and print behavior (#169, #212, #253).
- Native app regressions including NativeEventEmitter issues, landscape layout, miscellaneous product images, and stock-status API handling (#284).
- E2E reliability issues around IndexedDB VersionError, OPFS auth bootstrap, stale auth state, and OPFS/localStorage cleanup (#193, #275, #287).
- Storage/data integrity issues including atomic OPFS close handling, Android sync-storage corruption prevention, token refresh infinite loops, RxDB premium detection, RxDB schema validation, and table header alignment (#290, #291, #301, #302, #303).
- Orders and product UI bugs including catch-all order route params, mobile Orders filter suspense loops, infinite-scroll query pagination, viewport-fill after measurement, orders page load performance, column header press targets, variable product price consistency, variation popover empty states/custom attributes, and Product table header sorting (#296, #300, #305, #311, #313, #158, #242, #248, #261, #359, #360, #399).
- Refund UI bugs including only showing Refund for refundable order statuses and fixing refund modal tax display/remaining quantities (#171, #346).
- Product/customer component regressions including removable `ButtonPill` press forwarding, table sorting loops, and customer form dialog sizing (#177, #181, #468).
- Template Studio regressions including plugin-root docs, field tree layout, locale shuffle, A4 preview/print width, barcode preview errors/sizing, stripping `<barcode>` SVGs, renderer imports, template field sync, gallery previews, and debug log cleanup (#349, #381, #383, #385, #390, #400, #421, #422, #431, #446).
- Web/native payment and checkout compatibility including legacy POS checkout WebView mode and native WebView payment message dispatch (#348, #467).
- Installation and submodule update flow for hoisted `node_modules`, preinstall submodule updates, and private wiki submodule access in CI (#303, #327, #454).

## [1.8.11] - 2026-03-02

### Added
- Error count badge on the Logs drawer item
- Storage-level error handler wrapper for graceful RxDB error handling
- RxDB-specific error codes for conflict, schema, storage, and worker errors
- Sensitive field redaction across all logger output channels

### Fixed
- Auto receipt printing after checkout
- Custom Select trigger for touch screen activation
- Sync error toasts now log silently to DB instead of showing notifications
- Null/empty IDs in populate$ causing IndexedDB key errors
- Undefined values in local patches
- Web virtualized-list measure ref update loops
- Composite primary keys in storage error wrapper

### Changed
- Upgraded to Expo SDK 55
- Updated project dependencies

## [1.8.10] - 2026-02-18

### Fixed
- Variation context menu on the Product page
