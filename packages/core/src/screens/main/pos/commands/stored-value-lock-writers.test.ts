import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

it('every order writer is guarded or reviewed as not a cashier money edit', () => {
	const root = resolve(__dirname, '../../../../../../..');
	const writers: string[] = [];
	function scan(directory: string) {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const file = join(directory, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== 'node_modules') scan(file);
			} else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !entry.name.includes('.test.')) {
				if (
					/\b(?:localPatch|applyLocalPatch|writeOrderChanges|patchEngineResident)\s*\(/.test(
						readFileSync(file, 'utf8')
					)
				)
					writers.push(relative(root, file).split(sep).join('/'));
			}
		}
	}
	scan(join(root, 'packages/core/src'));
	expect(writers.sort()).toEqual([
		'packages/core/src/screens/main/coupons/commands/use-coupon-record.ts', // Coupon records.
		'packages/core/src/screens/main/customers/commands/use-customer-record.ts', // Customer records.
		'packages/core/src/screens/main/hooks/mutations/use-local-mutation.ts', // Generic mutation adapter.
		'packages/core/src/screens/main/hooks/mutations/use-mutation.ts', // Generic patch for catalogue, customer and coupon records.
		'packages/core/src/screens/main/orders/commands/use-order-record.ts', // Guarded; undoing a reopen restores status and identity meta.
		'packages/core/src/screens/main/pos/commands/money-owner-hint-writer.ts', // Writes only the money-owner hint meta.
		'packages/core/src/screens/main/pos/commands/settle-cart-write.ts', // guarded.
		'packages/core/src/screens/main/pos/commands/settlement-coordinator-provider.tsx', // System settlement.
		'packages/core/src/screens/main/pos/commands/use-customer-link-stamp.ts', // Stamps the acknowledged customer id.
		'packages/core/src/screens/main/pos/commands/use-order-fields-write.ts', // guarded.
		'packages/core/src/screens/main/pos/commands/use-order-ledger-write.ts', // Tender ledger.
		'packages/core/src/screens/main/pos/commands/use-tax-exempt.ts', // Repair boundary commit after settleCartWrite's guard.
		'packages/core/src/screens/main/pos/commands/write-order-changes.ts', // System settlement.
		'packages/core/src/screens/main/products/commands/use-catalogue-record.ts', // Product and variation records.
	]);
});
