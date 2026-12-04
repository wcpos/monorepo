import { describe, expect, it } from 'vitest';

import { encodeThermalTemplate } from '../index';
import { parseXml } from '../parse-xml';

describe('parseXml drawer nodes', () => {
	it('parses a pin5 drawer connector attribute', () => {
		expect(parseXml('<receipt><drawer connector="pin5" /></receipt>').children).toEqual([
			{ type: 'drawer', connector: 'pin5' },
		]);
	});
});

describe('parseXml thermal attribute ceilings (Free Thermal_Bounds.php)', () => {
	it('clamps paper-width to 120', () => {
		expect(parseXml('<receipt paper-width="100000"></receipt>').paperWidth).toBe(120);
	});

	it('clamps a size multiplier to 8 on both axes', () => {
		expect(parseXml('<receipt><size width="99">x</size></receipt>').children[0]).toMatchObject({
			type: 'size',
			width: 8,
			height: 8,
		});
	});

	it('clamps a barcode height to 255', () => {
		expect(
			parseXml('<receipt><barcode height="1000">123</barcode></receipt>').children[0]
		).toMatchObject({ type: 'barcode', height: 255 });
	});

	it('clamps a qrcode size to 16', () => {
		expect(
			parseXml('<receipt><qrcode size="99">code</qrcode></receipt>').children[0]
		).toMatchObject({ type: 'qrcode', size: 16 });
	});

	it('clamps an image width to 2000', () => {
		expect(
			parseXml('<receipt><image src="logo.png" width="99999" /></receipt>').children[0]
		).toMatchObject({ type: 'image', width: 2000 });
	});

	it('clamps feed lines to 50', () => {
		expect(parseXml('<receipt><feed lines="100000" /></receipt>').children[0]).toEqual({
			type: 'feed',
			lines: 50,
		});
	});

	it('clamps a column width to 120', () => {
		expect(
			parseXml('<receipt><row><col width="9999">x</col></row></receipt>').children[0]
		).toMatchObject({ type: 'row', children: [{ type: 'col', width: 120 }] });
	});

	it('clamps a digit string too long to be a safe integer to the ceiling', () => {
		expect(parseXml(`<receipt><feed lines="${'9'.repeat(400)}"/></receipt>`).children[0]).toEqual({
			type: 'feed',
			lines: 50,
		});
	});

	it('encodes an oversized feed as the 50-line feed', () => {
		expect(encodeThermalTemplate('<receipt><feed lines="100000"/></receipt>', {})).toEqual(
			encodeThermalTemplate('<receipt><feed lines="50"/></receipt>', {})
		);
	});
});
