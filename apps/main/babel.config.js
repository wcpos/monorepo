// Every route in the entry bundle on web, so an offline till can open checkout and the receipt.
// Here and not as `asyncRoutes` in app.config.ts: that file feeds the native fingerprint.
const syncRoutes = ({ types: t }) => ({
	visitor: {
		MemberExpression(path) {
			if (!path.matchesPattern('process.env.EXPO_ROUTER_IMPORT_MODE')) return;
			if (path.parentPath.isAssignmentExpression({ left: path.node })) return;
			path.replaceWith(t.stringLiteral('sync'));
		},
	},
});

module.exports = function (api) {
	api.cache(true);
	return {
		presets: ['babel-preset-expo'],
		env: {
			production: {
				plugins: [['transform-remove-console', { exclude: ['error', 'warn'] }]],
			},
		},
		overrides: [
			{
				// A function: Metro's cache key loads this config with no filename, where a RegExp throws.
				test: (file) => /[\\/]node_modules[\\/]expo-router[\\/]/.test(file),
				plugins: [syncRoutes],
			},
		],
	};
};
