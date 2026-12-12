/**
 * Receipt-email refusals from POST …/orders/{id}/email (contract §3). Proposed names, pending the
 * plugin ticket roadmap#633 (store side); when the plugin settles them, this file is the one place to change.
 */
export const ORDER_EMAIL_NO_RECIPIENT = 'wcpos_order_email_no_recipient';
export const ORDER_EMAIL_MISSING_ADDRESS = 'wcpos_order_email_missing_address';
