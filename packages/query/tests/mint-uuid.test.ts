import { mintUuid } from '../src/mint-uuid';

afterEach(() => jest.restoreAllMocks());

it('mints in lower case where randomUUID returns capitals', () => {
	jest
		.spyOn(globalThis.crypto, 'randomUUID')
		.mockReturnValue('ABCDEF00-0000-4000-8000-00000000ABCD');
	expect(mintUuid()).toBe('abcdef00-0000-4000-8000-00000000abcd');
});
