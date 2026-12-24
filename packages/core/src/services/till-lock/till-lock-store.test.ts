import { consumeCashierSheetRequest } from '../../screens/main/components/cashier-entry/cashier-sheet-request';
import {
	claimBootLockCheck,
	getTillLock,
	lockTill,
	resetTillLockForTests,
	unlockTill,
} from './till-lock-store';

beforeEach(() => {
	resetTillLockForTests();
	consumeCashierSheetRequest();
});

it('lockTill records by and at and requests the cashier sheet', () => {
	lockTill('amy', 1000);
	expect(getTillLock()).toEqual({ locked: true, by: 'amy', at: 1000 });
	expect(consumeCashierSheetRequest()).toBe(true);
	unlockTill();
	expect(getTillLock()).toEqual({ locked: false });
});

it('lockTill while locked keeps the first lock', () => {
	lockTill('amy', 1000);
	expect(consumeCashierSheetRequest()).toBe(true);
	lockTill('ben', 2000);
	expect(getTillLock()).toEqual({ locked: true, by: 'amy', at: 1000 });
	expect(consumeCashierSheetRequest()).toBe(false);
});

it('the start-lock check is claimed once, and never after the page has been unlocked', () => {
	expect(claimBootLockCheck()).toBe(true);
	expect(claimBootLockCheck()).toBe(false);
	resetTillLockForTests();
	lockTill('amy');
	unlockTill();
	expect(claimBootLockCheck()).toBe(false);
});
