import { skipFirstUnauthorized } from '../e2e/settled-answer';

function answer(status: number, route = 'push/products') {
	return { route: () => route, status: () => status };
}

const isProductsPush = (response: ReturnType<typeof answer>) =>
	response.route() === 'push/products';

describe('skipFirstUnauthorized', () => {
	it('skips the first matching 401 and takes the retry', () => {
		const matches = skipFirstUnauthorized(isProductsPush);
		expect(matches(answer(401))).toBe(false);
		expect(matches(answer(200))).toBe(true);
	});

	it('takes a second matching 401', () => {
		const matches = skipFirstUnauthorized(isProductsPush);
		expect(matches(answer(401))).toBe(false);
		expect(matches(answer(401))).toBe(true);
	});

	it.each([200, 403])('takes a %i at once', (status) => {
		expect(skipFirstUnauthorized(isProductsPush)(answer(status))).toBe(true);
	});

	it('never takes a response that does not match, and its 401 does not use up the skip', () => {
		const matches = skipFirstUnauthorized(isProductsPush);
		expect(matches(answer(200, 'push/orders'))).toBe(false);
		expect(matches(answer(401, 'push/orders'))).toBe(false);
		expect(matches(answer(401))).toBe(false);
		expect(matches(answer(401))).toBe(true);
	});

	it('gives each matcher its own skip', () => {
		const first = skipFirstUnauthorized(isProductsPush);
		const second = skipFirstUnauthorized(isProductsPush);
		expect(first(answer(401))).toBe(false);
		expect(second(answer(401))).toBe(false);
	});
});
