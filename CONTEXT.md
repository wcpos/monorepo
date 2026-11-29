# WCPOS Client

Domain language for the WCPOS client monorepo. Architecture vocabulary (module,
interface, seam, adapter, depth) follows the team's standing definitions.

## Language — Order Math

**Order math**:
The pure module (`@wcpos/order-math`) owning all client-side money calculation:
line/fee/shipping tax+totals, coupon engine, order totals, net payment.
_Avoid_: cart engine, totals service, calculator

**Settle**:
The one-pass pipeline (line items → coupon replay → percent fees → order totals)
that converts a cart snapshot into one atomic patch.
_Avoid_: recalculate-all, refresh totals

**SettlePatch**:
The atomic output of a settle — the exact order fields to persist in one write.

**Frozen regime**:
Mutation-time calculation: a line's taxes/totals are computed once at add/edit
and stored; later config or rate changes do not recompute them while no coupons
are applied. One exception (#1875): a cart customer write (`cart.customer.set`:
picking a customer or editing the address) that moves the order's tax location
to a different rate set re-taxes its active product lines and fixed fees in that
same write, tax fields only (price, subtotal and total kept). It does not run
when the order is server-owned, exempt or has a pending or authorized settlement
leg; an order no longer open (status not pos-open, pos-partial or pending)
refuses the whole write, address included.

**Settle regime**:
With active coupons, the settle recomputes line taxes from current rates with
coupon base = the POS price in `_woocommerce_pos_data`.

**CartConfig**:
The single immutable, constructor-built config object (rates, allRates,
calcTaxes, pricesIncludeTax, taxRoundAtSubtotal, dp, shippingTaxClass,
calcDiscountsSequentially). Assembled once, in the tax-rates provider.

**CouponContext**:
The prefetched plain-data coupon inputs (configs by code, product categories,
category parents) that cross the seam so the order math stays synchronous.

**Tombstone**:
A line marked for server-side deletion by nulling its key field (line_items:
product_id, fee_lines: name, shipping_lines: method_id, coupon_lines: code).
Tombstones flow through the settle untouched and never enter the math.

**EngineWarning**:
A fault surfaced as data in an order-math result (e.g. `malformed_pos_data`,
`unknown_tax_rate_id`) instead of a log call inside the math. Core has ONE sink
for them — `useReportEngineWarnings` in
`packages/core/src/screens/main/pos/contexts/order-engine-warnings` — called at
every engine call site in core, including settle. It logs the kind's error code
and raises the cart's totals banner; it never toasts.

**Quirk**:
A WooCommerce-parity behavior preserved deliberately, bug-for-bug, marked
`// QUIRK(parity)` in source with a pinning test.

**Net payment**:
Order total minus the absolute refunded amounts (`abs(amount ?? total)` per refund).

## Language — Sync demand

**Requirement**:
Component-declared demand expressed as data. The four kinds are targeted records,
search, orders browse, and product browse.

**Browse window**:
A bounded, seeded result window over the servable set: the orders browser or the
products browse window.

**Lane key**:
The engine-internal persisted identity of a demand lane. It is derived behind the
engine interface and surfaced read-only as `handle.queryKey`; callers never construct it.

**Represented**:
The extractor's verdict that a selector was fully expressed as wire dimensions, which
is the precondition for trusting coverage totals.

_Avoid_: queryKey grammar, descriptor string (in caller-facing documentation)

## Language — Logs

**Server sentence**:
The one plain-text sentence a WordPress REST error body gives for its cause — a
PHP fatal's first line plus its WordPress-relative location on a 5xx, else each
invalid param's reason, else the top-level message without its HTML. The fatal
form is built to fit the 200-character quote cap; the ledger observer caps the
rest when it quotes them.
_Avoid_: server message (the field `serverMessage` keeps its name), error message,
reason (`reason` is the body's `code`).

**Error code**:
A registry code (`SYNC104` style) from `error-registry.json`; a SPECIFIC code
exists iff the merchant response differs, and generic codes are the explicit
exception (see Generic code). Docs-linked, catalogue-backed, problems-only.
_Avoid_: legacy `ERROR_CODES` table (deprecated, dying)

**Event code**:
The stable engine identity an engine-written log row carries (`context.type`,
e.g. `engine.change-check-failed`). Non-engine rows may lack one — the UI falls
back to the persisted message, then the raw code. Support/AI-facing; surfaced
copyable in the row detail; never docs-linked.

**Description**:
The optional per-event one-sentence plain-language explanation in
`event-registry.json`, rendered only in a quiet row's expanded detail;
translated like event titles. In-app only.

**Generic code**:
A per-domain `…999` error code with honestly-unspecific catalogue copy, stamped
by boundaries when no specific merchant response differs.

**Registry debt**:
Every generic-code emission (`codeFallback: true`); a standing signal to mint a
specific code, never a resting state.

**Demotion clause**:
A warn/error row that needs no merchant response is mis-leveled — the remedy is
demoting the level, not minting a code.

**Kind filter**:
The Logs ledger's tappable LEVEL-pill filter: a strict display-kind match that
intersects the active preset chip; single-select, tap-again clears.

## Language — Fault counters

Several numbers across the health screens answer "how much is wrong /
outstanding". They use THREE definitions, and two of them contradict each other
on purpose: the same held open cart is unsent work and is not sync backlog.
Both answers are correct, because the questions differ. Unifying the numbers
would make both wrong. Every counter names the family it answers; a counter
whose name and exclusion rule disagree is the defect (#1561).

**Unsent work**:
The WHOLE mutation queue, no exclusions — pending, claimed, the rows held while
a cart is open, conflicts and dead letters alike. Answers _"is it safe to
reset?"_: a wipe destroys every one of them, so a row hidden from this count is
a sale nobody was warned about losing. Read by `countUnsentChanges` /
`subscribeToUnsentChanges`.
_Avoid_: pending changes, queue depth

**Sync backlog**:
The rows actively waiting on the NETWORK (`pending` or `claimed`), minus the
rows the engine holds by design while their cart is open, minus every terminal
row. Answers _"is sync healthy?"_: a deliberately-held row is not a fault, and a
terminal row waits on a human rather than on the store. Read as
`EngineMutationCounts.syncBacklog`.
_Avoid_: pending, unsent (that is Unsent work — a different number over the same queue)

**Needs a decision**:
The terminal rows awaiting a human: `conflicted` + `needs-revision` +
`rejected`. Answers _"what must someone act on?"_. Counted in two halves that
partition it, because the fixes differ — `needsDecisionUnresolved` (a 409:
changed on the server while a till was editing) and `needsDecisionRejected` (a
dead letter: permanently refused, nothing will retry it).
_Avoid_: conflicts (it includes the dead letters, which are not conflicts)

Two neighbouring numbers are NOT fault-counter families, and must never be
reconciled against one:

**Log volume**:
`eventsToday` / `errorsToday` — log rows written today, derived from the row
LEVEL. It counts what HAPPENED, not what is outstanding: a day with no errors
can still end with a full backlog, and a backlog cleared this morning still
leaves its errors in today's count.

**Transport error**:
`MetricsBucket.errors` — completed request attempts whose SETTLED verdict was a
failure. It counts network ATTEMPTS, not records: one queued record can produce
many, and a retried-then-acknowledged record leaves the queue having contributed
several.

## Language — Payments

Ruled 2026-08-28 on the payments-contract wayfinder map (wcpos/roadmap#97, ticket #102).

**Payment method**:
A gateway plus its POS configuration (enabled for POS, order, capture mode, defaults).
What the cashier picks and what reports and the filter group by. Every payment method
is backed by exactly one gateway.
_Avoid_: gateway (for this concept), tender (as a noun)

**Gateway**:
The WooCommerce integration object (`WC_Payment_Gateway`) and the Woo-side infrastructure
that comes with it — order-edit payment selection, refunds, the order's `payment_method`.
Cash and Card are gateways too (POS-registered, hidden from Woo's Payments page).

**Provider**:
The processor family an integration speaks to (`stripe`, `square`, `sumup`). One provider
may back several gateways; the app selects its driver by provider.

**Capture mode**:
How the money is taken for a payment. `manual` is the only Free mode; Pro registers the
rest. An open vocabulary: the app must understand any capture mode, and needs Pro only to
produce non-manual payments.

**Driver**:
The app-side harness module wrapping one provider's SDK. Ships in the public app,
disabled by default, switched on by the payment-method descriptor.

**Payment**:
One money event against an order — amount, method, status, provider references, receipt
fields. N per order; the order's paid state is derived from its payments.
_Avoid_: transaction (Woo's `_transaction_id` is a provider reference)

**Ledger**:
An order's payments and their refunds, in order.

**Split payment**:
An order paid by more than one payment — N ledger rows on the one WooCommerce order. There
are no parent or sub-orders (ruled 2026-09-02, wcpos/roadmap#103: a child order misreports
to Analytics and no Woo report exists to feed). Multiple cash payments are Free.

**Refund allocation**:
The part of a WooCommerce refund attributed to one payment row. A refund is still Woo's
refund child order; its allocations say which payments it reverses and by how much.

**Offline payment**:
A payment recorded on the device before the server knows of it, identified by a
client-minted id.

**Tendered / change**:
The cash pair. "Tender" is only ever this verb.

## Language — Extensibility

Ruled 2026-09-01 on the app-extensibility wayfinder map (wcpos/roadmap#120, ticket #121).

**Extension**:
A unit of functionality added to the POS app — a mini-app, a display page, or a driver
(later: add-on forms, layout components). Qualify as "POS extension" when ambiguous with
Woo extensions: a Woo extension (WordPress plugin) ships and registers one or more POS
extensions.
_Avoid_: plugin (for anything app-side), add-on (product-domain term — product add-ons)

**Plugin**:
A WordPress plugin, only — the free/Pro plugins and Woo extensions. Never an app-side unit.

**Who writes what** (ruled 2026-10-08, wcpos/roadmap#121 amendment):
Merchants customise with templates and settings; they never write React. Extension
developers write code, JS or React, against host components, and never ship their own
renderer or markup into the POS. The app owns the pixels of anything an extension adds to
the app's own screens; a mini-app or display page draws its own, inside its frame.

**Host component**:
One of the closed, versioned set of app components an extension may compose — field,
checkbox, button, banner, list and so on — rendered by the app with its theme, spacing and
touch targets. The only UI an extension can add to the app's own screens, whether it
arrives as declared UI or from sandboxed extension code (Shopify's POS UI Extensions shape).
_Avoid_: accepting markup, styles or a render function from an extension (the WooCommerce
Blocks checkout mistake)

**Declared UI**:
A static host-component tree carried in a server descriptor and rendered by the app with no
extension code — the config-class case of composing host components, defined as the static
case of the sandboxed-code tier so both share one schema. First consumer: the fields of a
payment-method descriptor (the email invoice gateway).

**Delivery class**:
How an extension reaches the app. Three classes under one umbrella, each with its own
integration surface: **config** (declarative arrangement — layout, settings), **web**
(remotely-served pages — mini-apps, display pages), **native** (build-time modules switched
on by server descriptor — drivers). What they share is the envelope and the registration
idiom, not one contract.

**Mini-app**:
An interactive web-class extension rendered in the app's WebView, speaking the bridge and
granted capabilities. First instance: the printer wizard.

**Display page**:
The host page a customer display renders, served from the merchant's site: it consumes the
broadcast, holds zero capabilities (no privileged host calls, so a broken or malicious
template cannot reach the app or hardware — it still has ordinary browser abilities and
sees the broadcast data), and re-renders the active display template on every event.
Shares the envelope with the bridge, not the contract.

**Slot**:
A named UI insertion point in the app, identified by a closed dotted id with the entry kind
last (`pos.columns.panel`, `pos.products.filter-bar.item`). First-party code registers
entries into slots in order via a static, typed registry (`@wcpos/core/extensions/slots`);
an extension's entry arrives as declared UI or a sandboxed host-component tree, never as a
component (ruled 2026-10-08; first-party registration stands for 2.0);
an entry receives a readonly subscribable value and an enumerated set of async methods the
host may reject, and never a database object. The name knowingly overlaps Expo Router's
`<Slot />` and Radix / `@rn-primitives/slot`; ours is disambiguated by module path. Ruled
wcpos/roadmap#139, 2026-09-03.
_Avoid_: target (Shopify's word for the same thing)

**Action event**:
A named thing the POS is about to do (`cart.line.add`), dispatched through a chain of hooks
before its one writer runs. Closed dotted list (`<domain>.<noun>.<verb>`, imperative); a new
event needs one writer function already in place, a typed result and a waiting consumer.
Complementary to RxDB: intent, the moment before the write and the power to refuse live here;
the fact of a change is an RxDB subscription. Ruled wcpos/roadmap#421, 2026-10-09;
`@wcpos/core/extensions/actions`.
_Avoid_: filter, event bus, "fire" (a bus is fire-and-forget; here the hook owns the result)

**Hook**:
A function `(ctx, e, next)` registered on an action event that observes (`next(e)`), rewrites
(`next({ ...e, payload })`) or refuses (`{ deny: { reasonKey } }` without `next`) it. `e` is
frozen plain data stamped with `actor` and `source`; `ctx` is read-only until the writer runs.
_Avoid_: listener (RxDB's side), middleware (we say hook), RxDB's own `preSave` for this

**Guard**:
A first-party hook (`tier: 'guard'`) that may refuse and fails closed: a timeout, a throw, a
return without `next`, or a disabled guard refuses the dispatch. Guards run last, right before
the writer, so they judge the payload after every extension's rewrite. An extension-tier hook
may only observe and rewrite and fails open.

**Bottom handler**:
The one function that writes for an action event; nothing else writes that collection for that
action. Every dispatch runs inside the order's mutation queue, so a rewrite lands on an
unchanged target.

**Command**:
A named thing the POS can be told to do (`pos.checkout.open`), raised by a key, a button, a
macro or a palette; it dispatches an action event or calls a host verb and never writes. Closed
dotted list. Ruled wcpos/roadmap#428, 2026-10-13; `@wcpos/core/extensions/commands`.
_Avoid_: shortcut (that is the key), action (that is the event)

**Hotkey**:
A chord bound to a command by the hotkeys module.
_Avoid_: hot key, keybinding

**Bridge**:
The versioned JSON postMessage channel between the host app and a mini-app:
request/response RPC with correlation ids, plus host-initiated events. Supersedes the
payment webview's ad-hoc messaging as the contract for new work.

**Envelope**:
The shared message structure on bridge and broadcast alike: protocol major version,
correlation id, namespaced action, payload.

**Handshake**:
The mandatory opening exchange on the bridge — the page posts `app.ready`, the host
replies `app.init` (locale, theme, platform, safe store subset, granted capabilities).
Nothing else flows before it.

**Capability**:
A named host function (`printers.scan`, `ui.toast`) granted per extension. The only path
from an extension to native functionality; hardware is always mediated by capabilities.

**Broadcast**:
The one-way, versioned, transport-agnostic stream of live cart/order events consumed by
display pages. Versioned from its first release — a user-customisable page makes it a
de facto public surface.

**Catalog**:
The host-fetched data list of available web-class extensions (id, title, URL, required
capabilities). Adding an entry whose capabilities the installed app already implements is
data, not an app release; a new capability still needs an app update.

**Driver**:
Consumed unchanged from Language — Payments: the native-class extension wrapping one
provider's SDK, disabled by default, switched on by the payment-method descriptor.

**Display template**:
A template document in the receipt mould that a display page renders against the order
snapshot: built-in or merchant-authored HTML with logicless placeholders, sections per
display state, and host-provided declarative behaviours; may opt into `<script>`.
_Avoid_: display page (that is the host, not the template)

**Display state**:
The state machine a display page exposes to templates: `idle`, `cart`, `payment`
(started / approved / declined / complete). Derived from the last broadcast snapshot.

**Signaling**:
The one-time exchange that lets two WebRTC peers (POS and display) find each other,
carried by the merchant's WordPress site as a mailbox; not the data path.

**Sale commit**:
The one dispatch of `checkout.tender.commit` for an order, made inside the order's queue
slot: it reads the balance there, counts the conditions, runs the tender guards and hands
the writer the session the gate stamped, re-verified.
_Avoid_: tender (as a noun), tender flow, checkout preparation, `prepareSale`

## Language — Cashiers & till

Ruled 2026-09-10 on the cashiers & till wayfinder map (wcpos/roadmap#202,
tickets #207, #208, #210, #209, #211, #212 and #213); the Register entry amended 2026-09-11 on #214.

**Cashier**:
A WordPress user who holds, or has held, POS access, seen through the cashier resource. A
user whose access is revoked stays a cashier — inactive — because past sales and closures
name them. Distinct from a Customer: the same person may also be a customer, and a cashier
may be chosen as a sale's customer.
_Avoid_: staff, team member, employee, operator, user (for this concept)

**Cashier directory**:
The list of every current and former cashier that any POS user may read: id, display name,
avatar, active. Nobody is ever removed from it — a former cashier stays resolvable, because
orders and closures point at them.

**Cashier record**:
One cashier's full record — names, roles, effective POS capabilities, allowed stores and
allowed registers, last access — readable by that cashier and by managers. The signed-in
cashier's own record is what the app gates its UI from: every gate reads a capability the
record serves, never a role name.
_Avoid_: profile, account (for this concept)

**Register**:
The identity of one cash drawer — the server record a session is opened on. The
register is not a page and has no menu item (ruled 2026-09-11 on wcpos/roadmap#214,
superseding the menu-item sentence of #207): it is a state of the POS screen — the cart
column is the "Open register" card while closed and the count while counting — plus one
Register panel opened from a bar at the top of the cart while open. The cashier is whoever
the app is signed in as; there is no register-level sign-in. A register is a server record:
every store has one by default, created with the store, and more are created in the plugin's
admin, never in the POS. A device holds only a pointer to its register — bound silently at
first sign-in when the store has one register, chosen once from a picker when it has more,
changed under the avatar — so a wiped device re-binds and loses no numbering. The register
is named on screen only when its store has more than one. A register is the drawer, not the
device: several devices may point at one register (two cashiers with their own tablets sharing
one cash drawer ring on the same session, each row stamped with its actor). A register belongs
to exactly one store, moved to another only by an administrator while it has no open session,
its numbering unbroken by the move. Every closure records the store the register belonged
to when it was written, and a store's figures are summed from those closures, so moving a
register moves no history. A store has any number of registers.
_Avoid_: till (prose synonym only, never in UI or code), station, device, terminal (that is
a card reader)

**Session**:
One register's opened-to-closed period: opened with a float, closed with a count. Keyed on
the register, never the cashier; several cashiers may ring on one session and every row
records who acted. States: `open` → `counting` → `closed`. UI verbs: "Open register" /
"Close register".
_Avoid_: shift (the time clock — clock in/out for payroll), cash tracking session, drawer shift

**Counting**:
The session state between "Close register" being pressed and the closure being written: no
sale may be tendered, the closer enters the counted totals, and the register may return to
`open` if the close is abandoned. A session is never `closed` without passing through it.
_Avoid_: closing (as a state name), pending close

**Opening float**:
The cash placed in the drawer when a session opens. Carries an expected value (suggested
from the previous close) and a counted value, so an opening variance exists.
_Avoid_: starting cash, opening balance

**Cash movement**:
A cash event inside a session that is not a sale, typed `paid_in`, `paid_out` or `no_sale`,
each with a reason. `paid_in` and `paid_out` carry a positive amount with the direction in
the type; `no_sale` carries a zero amount. A movement is never edited or deleted: a mistaken
one is **voided** by a new row that names it in `voided_by`, so the ledger only ever grows.
_Avoid_: drop, pickup (as types), adjustment, edit/delete (of a movement)

**No sale**:
The zero-amount, permissioned cash movement that opens the drawer without a sale.

**Expected**:
What a payment method should have taken over the session, per method. For cash it is the
drawer: the *counted* opening float + cash sales − cash refunds + paid in − paid out. For
any other payment method it is the sum of that method's payment rows bound to the session,
less its refunds. The opening variance is recorded on its own and never carries into the
closing variance — each compares a count against what was expected at that moment.

**Counted**:
What the closer declares was taken, entered as one total per payment method counted. Cash
is always counted; other payment methods may be, so a terminal batch that disagrees with
the till is caught. A denomination helper is a calculator and its breakdown is never
stored.
_Avoid_: actual

**Variance**:
Counted minus expected — over or short — for each payment method counted, recorded at open
(cash only) and at close. A method that was not counted has no variance, not a zero one.
_Avoid_: discrepancy, difference

**Blind count**:
A count entered by a cashier who cannot see the expected figure. Not a mode a merchant
switches on: it is the absence of the permission to view reports, so the same cashier also
cannot read the X-report or other registers' closures.
_Avoid_: hidden count, blind close

**Variance threshold**:
A store setting: the size of variance, over or short alike, beyond which a close needs an
override — the comparison ignores the sign. Blank means no threshold, and every variance
closes without one. Never per role and never per register.
_Avoid_: tolerance, max difference

**Override**:
A holder of `manage_woocommerce_pos_closures` (managers by default) approving, by entering
their own credential on the cashier's till, an action the cashier may not take alone: a
close beyond the variance threshold, a recount, closing a forgotten session from another
register. The record the action writes — the closure or the correction — names the cashier
as its actor and the manager as its approver, two identities, never one. A session closed
from another register is numbered on the forgotten register's behalf, so the sequence
stays gap-free.
_Avoid_: manager PIN, approval code, supervisor unlock

**Closure**:
The immutable, numbered document written when a session closes. One per session, not per
day: a closure may span or subdivide a calendar day. It stores its breakdowns as recorded —
per payment method, per tax rate, counted against expected for each payment method that
was counted, the cash movements — so reading it next year gives the figures printed on
the night. It carries two kinds of money figure and keeps them apart: payment figures,
summed from the payment rows bound to the session, and the grand total, a sales figure. Corrections are separate
records that point at it; the closure itself never changes.
_Avoid_: end of day, Z-report (for the record — that is its print), shift report

**Closure number**:
The closure's place in its register's sequence: ascending, gap-free, never reset, one
sequence per register. The register assigns it at close, so the print carries it even
offline; the server checks it on arrival and treats a gap or a duplicate as a fault, never
renumbering. Read with the register's name: "Closure 12 · Front counter".
_Avoid_: Z number, report id, global sequence

**Grand total**:
The tax-inclusive value of the sales that completed in a closure's session, with refunds
kept as a separate total rather than netted off. It is a sales figure keyed on completion,
deliberately not a payment figure: a deposit taken yesterday for a sale completed today is
in yesterday's payment figures and today's grand total, and the closure shows both, as a
layby always did. The pair is stored on every closure.
_Avoid_: net sales (for this concept), turnover (in UI), payments total (for this concept)

**Perpetual grand total**:
The running sum of a register's grand totals since its counters began — sales and refunds
as two counters — carried from each closure to the next, never decreasing and never reset,
including across upgrades. A store-wide figure is the sum across registers.
_Avoid_: lifetime sales, cumulative total, reset

**Recount**:
A correction that supplies a new counted figure for a closure after it was written,
with its actor and reason. The closure keeps the figure as recorded; the recount gives the
settled one.
_Avoid_: edit count, reopen, amend

**X-report / Z-report**:
The two printed renderings of the **Session report**: an X-report is the print of an open
session, read without closing it and never stored; a Z-report is the print of a closure,
printed once at close, every later print being a marked copy. Neither is a screen or a
picker entry — they are names for paper. The date-range sales summary the old Reports
screen printed under the name "Z-report" is the **Sales** report.
_Avoid_: Z-report (for any date-range summary), X-report (for anything on screen)

**Session report**:
The one report whose scope is a single session: opened and closed, float, counted against
expected, variance, movements, payment-method and tax breakdowns. Printing it for an open
session gives the X-report; for a closed session, the Z-report printed from its closure. The register panel's *Print
X-report* button is a shortcut into it; the **Closures** list is how a past session is
reached. One report, two prints, not two features.
_Avoid_: closure report, shift report, end-of-day report

**Sales**:
The what-sold and payment-mix report — count, gross, refunds, net, tax — **grouped by**
payment method, cashier, register, tax rate, item or category. One report with a grouping, never six
reports; the grouping words are what the picker searches. Takes either scope mode. By
session, the payment-method grouping sums payment and refund rows by tender-time session, the
drawer's basis, and every other grouping counts the sales that completed in the session,
the closure's basis; by range, membership is order-level, the sales that completed in the
range by the store's clock, and the same two bases apply within it. The payment-method
grouping shows what each method took and refunded and counts payments, never gross or
tax, which no payment row carries; every other grouping counts sales. The heading says
which.
_Avoid_: Z-report, range report, tender report, payment report, tax report, cashier report (as entries)

**Scope**:
What a report is *about*: either one **session**, current or past, or a **date range** in
the store's timezone. Every report declares which modes it accepts, so a question a report
cannot answer is unaskable rather than answered wrongly. The default is the open session
when there is one, otherwise today for a report that takes a range and the last session
for one that does not. Free is limited to the session mode and today on its own
register; wider ranges, other registers and other stores are Pro.
_Avoid_: filter (for the session/range choice), period (for a session)

**Report document**:
What a `report` template renders: a tabular core — the scope, columns, rows with cells in
column order, group subtotals and totals — beside the store, register, cashier, software,
fiscal and label blocks a receipt carries. A report adds its own figures as named keys
*beside* the core, never inside it, so one default template renders every report and a
template guards on an extra's key the way ADR 0039 prescribes. The Session report is not
one of these: it renders a closure-shaped document — the closure itself for a closed
session, the same shape built live from the open session for an X-report — through the
`closure` template type, and template types are never added to.
_Avoid_: report payload, report data (for this shape), report type (for a template type)

**Registered report**:
A report a plugin adds through the `woocommerce_pos_reports` filter in the Free plugin: a
key, a title, the scopes it accepts, a capability, and a query that returns a report
document for a resolved scope. It sits in the picker beside the built-ins, on Free under
the scope gate, and prints with the default report template unless it brings its own. It
is computed on the server, so it needs a connection; the built-ins are computed on the
device.
_Avoid_: custom report (for this concept), report plugin, third-party report type

**Business day**:
The trading day a closure belongs to: the day, in the **store's** timezone, on which its
session *opened*. A session that runs past midnight is one night's trade, never split, so
there is no configurable day-start setting. Stamped on the closure when it is written, so a
later change to the store's timezone moves no history. Day boundaries in every report are
the store's, not the device's: two tills in one shop never disagree about today.
_Avoid_: calendar day (for a closure), trading day start, cutoff time

**Session on the sale**:
Which session a sale's money belongs to. Each payment row binds to the session open on the
register when it was tendered, so a deposit taken yesterday counts in yesterday's drawer
and the balance paid today in today's. Expected and every payment figure on a closure are
summed from payment and refund rows by that tender-time session, never from the sale's
completing session or its order total. The sale itself records the session it completed
in; that key drives reports and receipts and the closure's grand total, which is a sales
figure and the one deliberate exception to the tender-time rule. Membership is only ever by the stamped session, never
inferred from a time window or from whichever session is open when the sale reaches the
server. **Sales** follows the scope: by session, its payment-method grouping sums payment and
refund rows by tender-time session and its other groupings count sales by completing
session, the closure's two bases; by date range, membership is order-level — the sales
that completed in the range by the store's clock — outside this rule, and the
payment-method grouping then sums the payment and refund rows of those sales, a payment
mix, so a split sale can show under different days in the two modes.
_Avoid_: shift on the order, current session (for a late-arriving sale)

**Unsynced**:
A closure whose session still has sales or movements the server has not acknowledged —
the till was offline or a row is stuck. The close is never blocked by it: the closure
records how many and how much were unsynced, and shows as unsynced until every named row
has landed.
_Avoid_: pending, incomplete, provisional (as the state name)

**Late sale**:
A sale (or cash movement) that reaches the server after its session's closure has been
written. It stays in the session it was rung in and the closure is never edited: a
correction row against the closure carries the change, and the closure reads as recorded
plus its corrections.
_Avoid_: orphan sale, moved sale, re-closing

**Settled**:
A closure's figure after its corrections are applied, shown beside the figure as recorded.
The recorded figure never changes; the settled one is what the drawer finally held.
_Avoid_: adjusted, corrected (as the figure's name), final

**Cashier on the sale**:
The one cashier a sale is credited to — the person whose token the server authenticated at
the sale, stamped server-side as `_pos_user`. There is one identity on a sale: the token
always follows the person, so this is never "the account the till was logged in as" with
a separate person behind it.
_Avoid_: sold by, salesperson, operator, staff member

**Rung up by**:
The cashier who created the sale, stamped write-once as `_pos_user_created`. It never
changes, so a reassigned sale still shows who took it.
_Avoid_: created by (for this concept), original cashier

**Reassignment**:
Changing the cashier on the sale (and, by the same rule, its store) after the fact, to any
active cashier. Gated by the single capability `reassign_woocommerce_pos_sales` — held by
administrators and shop managers by default, not by cashiers — covering the self-claim as
well. Audited by "rung up by" and an order note. A reassignment **never reopens or amends a
closure**: the closure reads as at close; live reports read the current cashier on the sale.
_Avoid_: transfer, change server, edit cashier

## Language — Permissions

**Permission**:
Something an owner switches per role on the Access screen, always a WordPress capability on the role.

**Action permission**:
The store refuses the write.

**Data permission**:
The store withholds a field from every response.

**Page permission**:
The page is gone, and its data is refused where the till does not need it.

**Own-sales scope**:
The store narrows every list to the cashier's own.

**Store setting**:
A till preference the owner sets once for the store; not a permission, not per role.

**Locked store setting**:
One a cashier may not change for themselves.

**Enforced by your store** / **Hidden at the till**:
The owner-facing words for the two tiers.

**Cashier PIN**:
A 4 to 6 digit code that lets a person take over or unlock a shared till as themselves.

**Permissions stamp**:
The 16-character value on every signed-in sync response that changes when the cashier's effective
permissions or their stores' settings change. When it differs from the one held, the till re-reads
the cashier record.
_Avoid_: permissions hash, version.

## Language — Products browse

**Tile grid**:
The products stage's fixed-column grid of Poster tiles. Columns come from the grid-columns
setting, widths are equal, order is kept, and a short last row is padded with empty tile
frames, never wrapped.
_Avoid_: wrap, flow layout, masonry, column grid.

## Language — POS panels

**Panel side**:
the edge a POS panel enters from, derived from its subject (cart → over the products,
products → over the cart, shell → right).
_Avoid_: overlay side, POS overlay side, products side.

## Language — Journeys

**Journey**:
A named, ordered thing a cashier does on 2.0, from a stable start state to a
checkable end state, written once as a module under `apps/main/e2e/journeys/`
and walked by three callers: its spec, its captures and its soak.
_Avoid_: flow, scenario, user story

**Journey step**:
One cashier-named `test.step()` in a journey module. Capture pins and docs
steps follow its number.
