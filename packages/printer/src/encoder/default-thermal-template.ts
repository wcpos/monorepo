/**
 * Default thermal XML template that replicates the layout of the
 * original hardcoded encodeReceipt encoder.
 *
 * Mustache data context expected:
 *   store.name, store.phone, store_tax_ids[],
 *   address_lines[].line,
 *   has_address_lines, has_phone, has_store_tax_ids,
 *   order_number, created_at_gmt,
 *   cashier_name, customer_name, customer_tax_id, has_customer_tax_id,
 *   customer_tax_ids[].{type, value, country, label}, has_customer_tax_ids,
 *   infoColLeft, infoColRight, nameColWidth, priceColWidth,
 *   formatted_lines[].{name, detail, line_total_fmt},
 *   subtotal_fmt, has_discount, discount_fmt,
 *   stored_value[].{label, amount_fmt, has_balance_after, balance_after_fmt},
 *   show_tax, tax_lines[].{label, amount_fmt},
 *   total_fmt, has_total_saved, total_saved_fmt,
 *   payments[].{method_title, amount_fmt, has_tendered, tendered_fmt, change_fmt},
 *   cut, openDrawer, columns
 */
export const DEFAULT_THERMAL_TEMPLATE = `<receipt paper-width="{{columns}}">
  <align mode="center">
    <bold><text>{{store.name}}</text></bold>
    {{#has_address_lines}}
    {{#address_lines}}
    <text>{{line}}</text>
    {{/address_lines}}
    {{/has_address_lines}}
    {{#has_phone}}
    <text>{{store.phone}}</text>
    {{/has_phone}}
    {{#has_store_tax_ids}}
    {{#store_tax_ids}}
    <text>{{label}}: {{value}}</text>
    {{/store_tax_ids}}
    {{/has_store_tax_ids}}
  </align>
  <feed lines="1" />
  <line />
  <align mode="center">
    <bold><text>{{#fiscal.document_label}}{{fiscal.document_label}}{{/fiscal.document_label}}{{^fiscal.document_label}}SALES RECEIPT{{/fiscal.document_label}}</text></bold>
  </align>
  <row>
    <col width="{{infoColLeft}}">Receipt #</col>
    <col width="{{infoColRight}}" align="right">{{order_number}}</col>
  </row>
  <row>
    <col width="{{infoColLeft}}">Date</col>
    <col width="{{infoColRight}}" align="right">{{created_at_gmt}}</col>
  </row>
  {{#cashier_name}}
  <row>
    <col width="{{infoColLeft}}">Cashier</col>
    <col width="{{infoColRight}}" align="right">{{cashier_name}}</col>
  </row>
  {{/cashier_name}}
  {{#customer_name}}
  <row>
    <col width="{{infoColLeft}}">Customer</col>
    <col width="{{infoColRight}}" align="right">{{customer_name}}</col>
  </row>
  {{/customer_name}}
  {{#has_customer_tax_id}}
  <row>
    <col width="{{infoColLeft}}">Tax ID</col>
    <col width="{{infoColRight}}" align="right">{{customer_tax_id}}</col>
  </row>
  {{/has_customer_tax_id}}
  <line />
  {{#formatted_lines}}
  <text>{{name}}</text>
  <row>
    <col width="{{nameColWidth}}">{{detail}}</col>
    <col width="{{priceColWidth}}" align="right">{{line_total_fmt}}</col>
  </row>
  {{/formatted_lines}}
  <line />
  <row>
    <col width="{{nameColWidth}}">Subtotal</col>
    <col width="{{priceColWidth}}" align="right">{{subtotal_fmt}}</col>
  </row>
  {{#has_discount}}
  <row>
    <col width="{{nameColWidth}}">Discount</col>
    <col width="{{priceColWidth}}" align="right">{{discount_fmt}}</col>
  </row>
  {{/has_discount}}
  {{#stored_value}}
  <row>
    <col width="{{nameColWidth}}">{{label}}</col>
    <col width="{{priceColWidth}}" align="right">{{amount_fmt}}</col>
  </row>
  {{#has_balance_after}}
  <row>
    <col width="{{nameColWidth}}">  Balance left</col>
    <col width="{{priceColWidth}}" align="right">{{balance_after_fmt}}</col>
  </row>
  {{/has_balance_after}}
  {{/stored_value}}
  {{#show_tax}}
  {{#tax_lines}}
  <row>
    <col width="{{nameColWidth}}">{{label}}</col>
    <col width="{{priceColWidth}}" align="right">{{amount_fmt}}</col>
  </row>
  {{/tax_lines}}
  {{/show_tax}}
  <bold>
  <row>
    <col width="{{nameColWidth}}">TOTAL</col>
    <col width="{{priceColWidth}}" align="right">{{total_fmt}}</col>
  </row>
  </bold>
  {{#has_total_saved}}
  <row>
    <col width="{{nameColWidth}}">Total saved</col>
    <col width="{{priceColWidth}}" align="right">{{total_saved_fmt}}</col>
  </row>
  {{/has_total_saved}}
  <line />
  {{#fiscal.is_refund_document}}<text>{{i18n.refunded_to}}</text>{{/fiscal.is_refund_document}}
  {{#payments}}
  <row>
    <col width="{{nameColWidth}}">{{method_title}}</col>
    <col width="{{priceColWidth}}" align="right">{{amount_fmt}}</col>
  </row>
  {{#has_tendered}}
  <row>
    <col width="{{nameColWidth}}">  Tendered</col>
    <col width="{{priceColWidth}}" align="right">{{tendered_fmt}}</col>
  </row>
  <row>
    <col width="{{nameColWidth}}">  Change</col>
    <col width="{{priceColWidth}}" align="right">{{change_fmt}}</col>
  </row>
  {{/has_tendered}}
  {{/payments}}
  <feed lines="1" />
  <align mode="center">
    <text>Thank you for your purchase!</text>
  </align>
  {{#fiscal.qr_payload}}
  <align mode="center"><qrcode size="4">{{fiscal.qr_payload}}</qrcode></align>
  {{/fiscal.qr_payload}}
  {{#fiscal.corrects}}<align mode="center"><text>{{i18n.corrects}} {{fiscal.corrects}}</text></align>{{/fiscal.corrects}}
  {{#fiscal.is_reprint}}
  <align mode="center"><bold><text>{{i18n.copy}} {{fiscal.reprint_count}} · {{order.printed.datetime}}</text></bold></align>
  {{/fiscal.is_reprint}}
  {{#software}}
  <align mode="center"><size width="1" height="1">
    {{#register.name}}<text>{{register.name}}</text>{{/register.name}}
    {{#fiscal.receipt_number}}<text>#{{fiscal.receipt_number}}</text>{{/fiscal.receipt_number}}
    {{#fiscal.sale_time.datetime}}<text>{{fiscal.sale_time.datetime}}</text>{{/fiscal.sale_time.datetime}}
    {{#software.name}}<text>{{software.name}}{{#software.plugin_version}} {{software.plugin_version}}{{/software.plugin_version}}{{#software.app_version}} · {{software.app_version}}{{/software.app_version}}</text>{{/software.name}}
  </size></align>
  {{/software}}
  <feed lines="3" />
  {{#openDrawer}}
  <drawer />
  {{/openDrawer}}
  {{#cut}}
  <cut />
  {{/cut}}
</receipt>`;
