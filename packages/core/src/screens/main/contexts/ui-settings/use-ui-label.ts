import * as React from 'react';

import get from 'lodash/get';

import { useT } from '../../../../contexts/translations';

export const useUILabel = () => {
	const t = useT();

	/**
	 *
	 */
	const getLabel = React.useCallback(
		(id: string, key: string) => {
			const labels = {
				'pos-products': {
					showOutOfStock: t('common.show_out-of-stock_products'),
					image: t('common.image'),
					name: t('common.product_name'),
					stock_quantity: t('common.stock'),
					sku: t('common.sku'),
					barcode: t('common.barcode'),
					categories: t('common.categories'),
					tags: t('common.tags'),
					brands: t('common.brands'),
					type: t('common.type'),
					cost_of_goods_sold: t('common.cost_of_goods_sold'),
					regular_price: t('common.regular_price_2'),
					on_sale: t('common.on_sale'),
					price: t('common.price'),
					tax: t('common.tax'),
					actions: t('common.actions'),
					attributes: t('common.attributes'),
					meta_data: t('common.meta_data'),
					metaDataKeys: t('common.meta_data_keys'),
					viewMode: t('common.view_mode'),
					browseBy: t('pos_products.browse_by'),
					filterBar: t('common.filter_bar'),
					stock_status: t('common.stock_status'),
					featured: t('common.featured'),
					sortBy: t('common.sort_by'),
					sortDirection: t('common.sort_direction'),
					gridColumns: t('common.tile_size'),
					category: t('common.categories'),
				},
				'pos-cart': {
					position: t('common.panel_position'),
					openOrdersPosition: t('pos_cart.open_orders_position'),
					autoShowReceipt: t('common.automatically_show_receipt_after_checkout'),
					autoPrintReceipt: t('common.automatically_print_receipt_after_checkout'),
					openDrawerOnMovement: t('pos_cart.open_drawer_on_movement'),
					quickDiscounts: t('common.quick_discounts'),
					quantity: t('pos_cart.qty_abbrev'),
					image: t('common.image'),
					split: t('pos_cart.split_qty'),
					name: t('common.name'),
					sku: t('common.sku'),
					price: t('common.price'),
					regular_price: t('common.regular_price'),
					on_sale: t('common.on_sale'),
					total: t('common.total'),
					subtotal: t('common.subtotal'),
					tax: t('common.tax'),
					actions: t('common.actions'),
				},
				products: {
					image: t('common.image'),
					id: t('common.id'),
					name: t('common.product'),
					stock_quantity: t('common.stock'),
					stock_status: t('common.stock_status'),
					sku: t('common.sku'),
					barcode: t('common.barcode'),
					categories: t('common.categories'),
					tags: t('common.tags'),
					brands: t('common.brands'),
					type: t('common.type'),
					cost_of_goods_sold: t('common.cost_of_goods_sold'),
					price: t('common.price'),
					regular_price: t('common.regular_price'),
					sale_price: t('common.sale_price'),
					tax: t('common.tax'),
					date_created_gmt: t('common.date_created'),
					date_modified_gmt: t('common.date_modified'),
					actions: t('common.actions'),
					attributes: t('common.attributes'),
				},
				orders: {
					status: t('common.status'),
					number: t('common.order_number'),
					created_via: t('common.created_via'),
					customer_id: t('common.customer'),
					billing: t('common.billing_address'),
					shipping: t('common.shipping_address'),
					products: t('common.products'),
					customer_note: t('common.customer_note'),
					date_created_gmt: t('common.date_created'),
					date_modified_gmt: t('common.date_modified'),
					date_completed_gmt: t('common.date_completed'),
					date_paid_gmt: t('common.date_paid_2'),
					cashier: t('common.cashier'),
					register: t('common.register'),
					payment_method: t('common.payment_method'),
					total: t('common.total'),
					receipt: t('common.receipt'),
					actions: t('common.actions'),
				},
				coupons: {
					active: t('coupons.active'),
					code: t('common.code'),
					amount: t('common.amount'),
					discount_type: t('common.type'),
					description: t('common.description'),
					status: t('common.status'),
					usage_count: t('common.usage'),
					date_expires_gmt: t('common.expiry_date'),
					date_created_gmt: t('common.date_created'),
					date_modified_gmt: t('common.date_modified'),
					actions: t('common.actions'),
				},
				customers: {
					avatar_url: t('common.image'),
					id: t('common.id'),
					first_name: t('common.first_name'),
					last_name: t('common.last_name'),
					email: t('common.email'),
					billing: t('common.billing_address'),
					shipping: t('common.shipping_address'),
					role: t('common.role'),
					username: t('common.username'),
					date_created_gmt: t('common.date_created'),
					date_modified_gmt: t('common.date_modified'),
					actions: t('common.actions'),
				},
				'reports-orders': {
					select: t('common.select'),
					status: t('common.status'),
					number: t('common.order_number'),
					created_via: t('common.created_via'),
					customer_id: t('common.customer'),
					billing: t('common.billing_address'),
					shipping: t('common.shipping_address'),
					products: t('common.products'),
					date_created_gmt: t('common.date_created'),
					date_modified_gmt: t('common.date_modified'),
					date_completed_gmt: t('common.date_completed'),
					date_paid_gmt: t('common.date_paid'),
					cashier: t('common.cashier'),
					register: t('common.register'),
					payment_method: t('common.payment_method'),
					total: t('common.total'),
				},
			};

			return get(labels, [id, key], t('common.label_not_found', { item: key }));
		},
		[t]
	);

	/**
	 * A column's display sub-option, in the owner's words: what the switch adds, not the
	 * column header it belongs to (property rows rule 8, the name test).
	 */
	const getDisplayLabel = React.useCallback(
		(id: string, columnKey: string, displayKey: string) => {
			const labels = {
				'pos-products': {
					name: {
						stock_quantity: t('ui_settings.stock_under_the_name'),
						sku: t('ui_settings.sku_under_the_name'),
						barcode: t('ui_settings.barcode_under_the_name'),
						categories: t('ui_settings.categories_under_the_name'),
						tags: t('ui_settings.tags_under_the_name'),
						brands: t('ui_settings.brands_under_the_name'),
						attributes: t('ui_settings.attributes_under_the_name'),
						meta_data: t('ui_settings.custom_fields_under_the_name'),
					},
					price: {
						tax: t('ui_settings.tax_under_the_price'),
						on_sale: t('ui_settings.show_the_sale'),
					},
				},
				'pos-cart': {
					quantity: { split: t('ui_settings.split_link') },
					name: { sku: t('ui_settings.sku_under_the_name') },
					price: { on_sale: t('ui_settings.show_the_sale') },
					subtotal: { tax: t('ui_settings.tax_under_the_subtotal') },
					total: {
						tax: t('ui_settings.tax_under_the_total'),
						on_sale: t('ui_settings.show_the_sale'),
					},
				},
				products: {
					name: {
						sku: t('ui_settings.sku_under_the_name'),
						barcode: t('ui_settings.barcode_under_the_name'),
						attributes: t('ui_settings.attributes_under_the_name'),
					},
					price: { tax: t('ui_settings.tax_under_the_price') },
					regular_price: { tax: t('ui_settings.tax_under_the_price') },
					sale_price: { tax: t('ui_settings.tax_under_the_price') },
				},
				orders: {
					customer_id: {
						billing: t('ui_settings.billing_address_under_the_customer'),
						shipping: t('ui_settings.shipping_address_under_the_customer'),
					},
					total: { payment_method: t('ui_settings.payment_method_under_the_total') },
				},
				'reports-orders': {
					total: { payment_method: t('ui_settings.payment_method_under_the_total') },
				},
			};

			return get(
				labels,
				[id, columnKey, displayKey],
				t('common.label_not_found', { item: displayKey })
			);
		},
		[t]
	);

	return {
		getLabel,
		getDisplayLabel,
	};
};
