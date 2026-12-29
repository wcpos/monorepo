import { createRxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateZSchemaStorage } from 'rxdb/plugins/validate-z-schema';

import type { UserDatabase, UserDocument } from '@wcpos/database';
import '@wcpos/database/plugins';
import { userCollections } from '@wcpos/database/collections';

import {
	applyEmbeddedBootPayload,
	clearSessionPointer,
	commitSessionPointer,
	recordSiteInfo,
	removeSite,
	saveConnectedSite,
	SiteIdentityClashError,
	taxIdMetaKeys,
} from '../../src/user-db';

jest.mock('uuid', () => ({ v4: () => `uuid-${Math.random().toString(36).slice(2)}` }));

let db: UserDatabase;
let user: UserDocument;
const keys = ['_billing_vat_number', '_billing_cpf'];
const site = { uuid: 'site-a', url: 'https://a.test', tax_id_meta_keys: keys };
const saved = async (id: string) =>
	(await db.getLocal(`tax-id-meta-keys:${id}`))?.toJSON(true).data;

beforeEach(async () => {
	db = await createRxDatabase({
		name: `tax_keys_${Math.random().toString(36).slice(2)}`,
		storage: wrappedValidateZSchemaStorage({ storage: getRxStorageMemory() }),
		localDocuments: true,
		ignoreDuplicate: true,
	});
	await db.addCollections({
		users: userCollections.users,
		sites: userCollections.sites,
		wp_credentials: userCollections.wp_credentials,
		stores: userCollections.stores,
	});
	user = await db.users.insert({ uuid: 'global-user', sites: [] });
});

afterEach(async () => {
	await db.close();
});

it.each([false, true])('hydrates offline after restart (signed out: %s)', async (signOut) => {
	const ids = { siteID: site.uuid };
	const doc = await db.sites.insert({ uuid: site.uuid });
	await db.addState('v2');
	await commitSessionPointer(db, ids);
	await recordSiteInfo(doc, { wcpos_version: '2.1', tax_id_meta_keys: keys });
	if (signOut) await clearSessionPointer(db);
	expect(taxIdMetaKeys(site.uuid)).toEqual(keys);
	await jest.isolateModulesAsync(async () => {
		const fresh = await import('../../src/user-db/tax-id-meta-keys');
		const { hydrateUserSession } = await import('../../src/user-db/session');
		expect(fresh.taxIdMetaKeys(site.uuid)).toEqual([]);
		await hydrateUserSession(db, ids);
		expect(fresh.taxIdMetaKeys(site.uuid)).toEqual(keys);
	});
});

it('removes just one site’s keys and saves them again on reconnect', async () => {
	const other = { uuid: 'site-b', url: 'https://b.test', tax_id_meta_keys: ['_other'] };
	await saveConnectedSite(db, user, { ...site }, site.url);
	await saveConnectedSite(db, user, { ...other }, other.url);
	await removeSite(user, site.uuid);
	expect(await db.getLocal(`tax-id-meta-keys:${site.uuid}`)).toBeNull();
	expect(taxIdMetaKeys(site.uuid)).toEqual([]);
	expect(await saved(other.uuid)).toEqual({ keys: other.tax_id_meta_keys });
	expect(taxIdMetaKeys(other.uuid)).toEqual(other.tax_id_meta_keys);
	await saveConnectedSite(db, user, { ...site }, site.url);
	expect(await saved(site.uuid)).toEqual({ keys });
	expect(taxIdMetaKeys(site.uuid)).toEqual(keys);
});

it('refreshes keys separately from the site and clears them for empty and older answers', async () => {
	const doc = await saveConnectedSite(db, user, { ...site }, undefined);
	const versions = { wcpos_version: '2.1' };
	await recordSiteInfo(doc, { ...versions, tax_id_meta_keys: ['_new'] });
	expect(doc.getLatest().toJSON()).not.toHaveProperty('tax_id_meta_keys');
	expect(taxIdMetaKeys(site.uuid)).toEqual(['_new']);
	expect(await saved(site.uuid)).toEqual({ keys: ['_new'] });
	await recordSiteInfo(doc, { ...versions, tax_id_meta_keys: [] });
	expect(taxIdMetaKeys(site.uuid)).toEqual([]);
	expect(await saved(site.uuid)).toEqual({ keys: [] });
	await saveConnectedSite(db, user, { ...site }, undefined);
	await recordSiteInfo(doc, versions);
	expect(taxIdMetaKeys(site.uuid)).toEqual([]);
	expect(await saved(site.uuid)).toEqual({ keys: [] });
});

it('keeps only string keys when refreshing site info', async () => {
	const doc = await saveConnectedSite(db, user, { ...site }, undefined);
	await recordSiteInfo(doc, {
		wcpos_version: '2.1',
		tax_id_meta_keys: ['_vat', 5, null, { key: '_x' }, '_cpf'],
	});
	expect(taxIdMetaKeys(site.uuid)).toEqual(['_vat', '_cpf']);
	expect(await saved(site.uuid)).toEqual({ keys: ['_vat', '_cpf'] });
});

it('saves the raw connect keys before parsing can discard them', async () => {
	const doc = await saveConnectedSite(db, user, { ...site }, site.url);
	expect(doc.toJSON()).not.toHaveProperty('tax_id_meta_keys');
	expect(await saved(site.uuid)).toEqual({ keys });
	expect(taxIdMetaKeys(site.uuid)).toEqual(keys);
});

it('saves the site keys from embedded boot', async () => {
	await applyEmbeddedBootPayload(db, { site, wp_credentials: { uuid: 'cashier' } }, user);
	expect(await saved(site.uuid)).toEqual({ keys });
	expect(taxIdMetaKeys(site.uuid)).toEqual(keys);
});

it('leaves saved keys alone when the same uuid connects at another address', async () => {
	await saveConnectedSite(db, user, { ...site }, site.url);
	const clone = { ...site, url: 'https://clone.test', tax_id_meta_keys: [] };
	await expect(saveConnectedSite(db, user, clone, clone.url)).rejects.toBeInstanceOf(
		SiteIdentityClashError
	);
	expect(await saved(site.uuid)).toEqual({ keys });
	expect(taxIdMetaKeys(site.uuid)).toEqual(keys);
});
