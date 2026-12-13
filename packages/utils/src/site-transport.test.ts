import { sitesLiteral } from '../../database/src/collections/schemas/sites';
import { siteTransportOf, toPreambleSite } from './request-preamble';

// 263f85dc2: a verdict the site record stores but a reader's hand-picked copy dropped.
const schemaVerdicts = Object.keys(sitesLiteral.properties)
	.filter((key) => key.startsWith('use_'))
	.sort();

it('projects exactly the use_* verdicts the sites schema stores', () => {
	expect(Object.keys(siteTransportOf({})).sort()).toEqual(schemaVerdicts);
});

it('copies every verdict value and nothing else', () => {
	const site = Object.fromEntries(schemaVerdicts.map((key) => [key, true]));
	expect(siteTransportOf({ ...site, wp_api_url: 'https://shop.test/wp-json/' } as never)).toEqual(
		site
	);
	expect(toPreambleSite(site)).toMatchObject(site);
});
