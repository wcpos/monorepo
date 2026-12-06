import * as React from 'react';

import get from 'lodash/get';

import {
	createTokenRefreshHandler,
	isAsleepBlock,
	requestStateManager,
	useHttpClient,
	type WcposRequestConfig,
} from '@wcpos/hooks/use-http-client';
import { isExpectedPreflightBlock } from '@wcpos/hooks/use-http-client/is-expected-preflight-block';
import { extractErrorMessage } from '@wcpos/hooks/use-http-client/parse-wp-error';
import {
	getErrorMessage,
	getLogger,
	isErrorReported,
	markErrorReported,
	redactSensitiveText,
} from '@wcpos/utils/logger';
import { ERROR_CATALOGUE, ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';
import { permissionRegistrySupported } from '@wcpos/utils/permission-registry';
import { toPreambleSite } from '@wcpos/utils/request-preamble';
import { deriveSyntheticPathBase, deriveSyntheticPathRoot } from '@wcpos/utils/rest-transport';
import { useDocField } from '@wcpos/query';
import {
	clearCashierCapabilities,
	credentialsTokenOwner,
	type ReadonlySiteRecord,
	type ReadonlyWpCredentialsRecord,
	recordCashierProfile,
} from '@wcpos/query/user-db';

import { useAppState } from '../contexts/app-state';
import { extractValidJSON } from '../screens/main/hooks/use-rest-http-client/extract-valid-json';
import { useReportUpdateRequired } from './use-update-required';
import { storeRequestFailureCode } from '../utils/store-request-failure-code';
import { storeAnsweredWithStatus } from '../services/permissions-refresh/store-answered-with-status';

const appLogger = getLogger(['wcpos', 'app', 'validation']);

/** Enough of a text cashier body to tell a PHP notice from an HTML page, never more. */
const BODY_PREVIEW_CHARS = 120;

function bodyPreview(body: string): string {
	return redactSensitiveText(body).slice(0, BODY_PREVIEW_CHARS);
}

/** Mark an error as already logged, so the outer catch does not write a second row. */
function reported<T>(error: T): T {
	markErrorReported(error);
	return error;
}

/** The cashier profile read for one login, sent with that login's own token. */
export function cashierRequest(site: ReadonlySiteRecord, userId: number, accessToken: string) {
	const pathApiUrl = deriveSyntheticPathBase(site.wcpos_api_url!);
	const config: WcposRequestConfig = {
		wcposPreamble: {
			purpose: 'cashier',
			accessToken,
			wpJsonRoot: deriveSyntheticPathRoot(site.wp_api_url ?? pathApiUrl),
			site: toPreambleSite(site),
		},
	};
	// The REST client's v1 migration persists a base with no trailing slash (`…/wcpos/v2`).
	return { endpoint: `${pathApiUrl.replace(/\/+$/, '')}/cashier/${userId}`, config };
}

/**
 * Another plugin's text in front of the JSON leaves axios a string body (POS-2KN). Recover it
 * the way the REST client does, but only accept the cashier itself: an unrelated object in the
 * text must not validate.
 */
export function recoverCashierBody(raw: unknown, userId: number) {
	if (typeof raw !== 'string' || !raw.includes('{')) return null;
	const recovered = extractValidJSON(raw) as { id?: unknown } | null;
	return recovered && typeof recovered === 'object' && !Array.isArray(recovered)
		? recovered.id === userId
			? recovered
			: null
		: null;
}

interface Props {
	site: ReadonlySiteRecord;
	wpUser: ReadonlyWpCredentialsRecord;
}

interface UserValidationResult {
	isValid: boolean;
	isLoading: boolean;
	error: string | null;
}

/**
 * Hook to validate user credentials against the cashier endpoint
 */
export const useUserValidation = ({ site, wpUser }: Props): UserValidationResult => {
	const [isValid, setIsValid] = React.useState(true); // Start optimistic
	const [isLoading, setIsLoading] = React.useState(false);
	const [error, setError] = React.useState<string | null>(null);

	// Use reactive state for access token to get latest value
	const accessToken = useDocField(wpUser, (value) => value.access_token);
	const refreshToken = useDocField(wpUser, (value) => value.refresh_token);
	const userId = useDocField(wpUser, (value) => value.id);

	// Use stable values for site to avoid unnecessary re-renders
	const siteUrl = site.url;
	const apiUrl = site.wcpos_api_url;
	const wpApiUrl = site.wp_api_url;
	const useJwtAsParam = site.use_jwt_as_param;
	const useRestRouteParam = site.use_rest_route_param;
	const useProtocolHeaders = site.use_protocol_headers ?? false;
	const wcposVersion = site.wcpos_version;

	// Get userDB and user for store merging
	const { userDB, user } = useAppState();

	// Create HTTP client without token refresh for the refresh requests
	const baseHttpClient = useHttpClient();

	// Create token refresh handler with stable dependencies
	const tokenRefreshHandler = React.useMemo(() => {
		return createTokenRefreshHandler({
			site: {
				wcpos_api_url: apiUrl,
				wp_api_url: wpApiUrl,
				use_jwt_as_param: useJwtAsParam,
				use_rest_route_param: useRestRouteParam,
				use_protocol_headers: useProtocolHeaders,
				wcpos_version: wcposVersion,
				url: siteUrl,
			},
			wpUser: { ...credentialsTokenOwner(wpUser), id: userId, refresh_token: refreshToken },
			getHttpClient: () => baseHttpClient,
		});
	}, [
		apiUrl,
		wpApiUrl,
		useJwtAsParam,
		useRestRouteParam,
		useProtocolHeaders,
		wcposVersion,
		siteUrl,
		userId,
		refreshToken,
		baseHttpClient,
		wpUser,
	]);

	// The server's protocol-gate refusal (426 wcpos_update_required) latches the
	// per-site gate under wp_api_url — the key the sync engine and the in-app
	// UpdateRequiredGate use — so the login card shows the update notice instead
	// of "Re-authenticate" and "No stores found".
	const onUpdateRequired = useReportUpdateRequired(wpApiUrl);

	// Create HTTP client with token refresh handler
	const httpClient = useHttpClient([tokenRefreshHandler], onUpdateRequired, wpApiUrl);

	// Add a ref to track if validation is already in progress
	const validationInProgress = React.useRef(false);

	// Add a ref to track the last validation attempt to prevent duplicate validations
	const lastValidationKey = React.useRef<string>('');

	// A validation attempt blocked while the tab was hidden clears
	// lastValidationKey and waits here: waking bumps the tick, re-running the
	// effect, and the key guard skips the re-run when nothing was deferred.
	const [wakeTick, setWakeTick] = React.useState(0);
	React.useEffect(() => {
		return requestStateManager.onWake(() => setWakeTick((tick) => tick + 1));
	}, []);

	React.useEffect(() => {
		// Create a unique key for this validation attempt
		const validationKey = `${userId}-${accessToken?.slice(-10)}`;

		// Skip if already validating or if this is the same as the last validation
		if (validationInProgress.current || lastValidationKey.current === validationKey) {
			return;
		}

		// Only validate if we have the required data. The "missing data" outcome is
		// derived during render (see `missingRequiredData` below), so here we just
		// skip the async work without touching state.
		if (!apiUrl || !userId || !accessToken) {
			appLogger.debug('[stores] SKIPPING user validation — missing required data', {
				context: {
					hasApiUrl: !!apiUrl,
					apiUrl,
					hasUserId: !!userId,
					userId,
					hasAccessToken: !!accessToken,
					siteUrl,
					siteUuid: site.uuid,
				},
			});
			return;
		}

		appLogger.debug('[stores] useUserValidation effect running', {
			context: {
				userId,
				apiUrl,
				siteUrl,
				siteUuid: site.uuid,
				wpUserUuid: wpUser.uuid,
				currentWpUserStores: wpUser.stores,
			},
		});

		const validateUser = async () => {
			validationInProgress.current = true;
			lastValidationKey.current = validationKey;

			// Reset state
			setIsLoading(true);
			setError(null);

			/**
			 * Fetch user data from server (HTTP operation)
			 */
			const fetchUserData = async () => {
				try {
					const { endpoint, config: requestConfig } = cashierRequest(site, userId, accessToken);

					appLogger.debug('Validating user credentials', {
						context: {
							userId,
							siteUrl,
							useJwtAsParam,
						},
					});

					appLogger.debug('[stores] GET cashier endpoint', {
						context: { endpoint, userId, siteUrl },
					});
					const response = await httpClient.get(endpoint, requestConfig);
					appLogger.debug('[stores] cashier response received', {
						context: {
							status: response?.status,
							hasData: !!response?.data,
							dataStoresType: typeof response?.data?.stores,
							dataStoresLength: Array.isArray(response?.data?.stores)
								? response.data.stores.length
								: undefined,
						},
					});

					// Check if response is successful
					if (!response || response.status < 200 || response.status >= 300) {
						const errorMsg = `Invalid response status: ${response?.status}`;
						appLogger.error('User validation failed', {
							code: ERROR_CODES.AUTH_UNEXPECTED,
							context: {
								status: response?.status,
								statusText: response?.statusText,
								userId,
								siteUrl,
							},
						});
						throw reported(new Error(errorMsg));
					}

					const raw = get(response, 'data', {});
					let data = raw;

					const recovered = recoverCashierBody(raw, userId);
					if (recovered) {
						data = recovered;
						appLogger.warn('Cashier response was text instead of JSON - recovered', {
							code: ERROR_CODES.STORE_RESPONSE_MALFORMED,
							context: { userId, siteUrl, bodyPreview: bodyPreview(raw) },
						});
					}

					// Check if data exists and has expected structure
					if (!data || typeof data !== 'object') {
						const errorMsg = 'Invalid response data';
						const contentType = get(response, ['headers', 'content-type']);
						appLogger.error('User validation response contains no valid data', {
							code: ERROR_CODES.AUTH_UNEXPECTED,
							context: {
								userId,
								siteUrl,
								hasData: !!data,
								dataType: typeof raw,
								contentType: typeof contentType === 'string' ? contentType : undefined,
								...(typeof raw === 'string' && { bodyPreview: bodyPreview(raw) }),
							},
						});
						throw reported(new Error(errorMsg));
					}

					// Sanity check: verify that the response ID matches the expected user ID
					if (data.id !== undefined && data.id !== userId) {
						const errorMsg = `User ID mismatch: expected ${userId}, got ${data.id}`;
						appLogger.error('User validation failed - ID mismatch', {
							code: ERROR_CODES.AUTH_UNEXPECTED,
							context: {
								expectedUserId: userId,
								receivedUserId: data.id,
								siteUrl,
							},
						});
						throw reported(new Error(errorMsg));
					}

					return data;
				} catch (error: any) {
					if (isAsleepBlock(error)) {
						throw error; // Expected while the tab is hidden — handled by the caller.
					}
					// Extract the WooCommerce/WordPress error message from the response
					const serverMessage = extractErrorMessage(
						error?.response?.data,
						'Failed to fetch user data from server'
					);
					// Forensic: the rethrow below reaches the one terminal row ("[stores]
					// validation FAILED"); logging here too made two rows per failure.
					appLogger.debug(serverMessage, {
						context: {
							error: getErrorMessage(error),
							userId,
							siteUrl,
						},
					});
					throw error;
				}
			};

			try {
				// Fetch user data from server
				const data = await fetchUserData();

				// Update local database with fetched data
				await recordCashierProfile(userDB, wpUser, data, {
					userUuid: user.uuid,
					siteUuid: site.uuid,
					registry: permissionRegistrySupported(site.wcpos_version),
				});

				appLogger.debug('[stores] validation complete, wpUser.stores after patch', {
					context: {
						wpUserUuid: wpUser.uuid,
						storesAfter: wpUser.getLatest().stores,
					},
				});
				setIsValid(true);
			} catch (error) {
				if (!isAsleepBlock(error)) {
					const status = storeAnsweredWithStatus(error);
					// As on main, 2.0.x keeps the stored list on a store error because an unknown list grants access.
					if (
						status !== null &&
						status !== 401 &&
						permissionRegistrySupported(site.wcpos_version)
					) {
						try {
							await clearCashierCapabilities(wpUser);
						} catch (clearError) {
							appLogger.warn('Failed to clear cashier capabilities', {
								context: { error: getErrorMessage(clearError), userId, siteUrl },
							});
						}
					}
				}
				if (isAsleepBlock(error)) {
					// Defer, don't fail: clear the key so the wake tick re-runs this
					// validation, and leave isValid untouched — nothing was proven wrong.
					lastValidationKey.current = '';
					appLogger.debug('[stores] validation deferred — app is in background', {
						context: { userId, siteUrl },
					});
				} else if (isErrorReported(error)) {
					// The failing step already wrote its own coded row.
					setError(getErrorMessage(error));
					setIsValid(false);
				} else {
					const errorMsg = getErrorMessage(error);
					// Runs on every app mount and only leaves the cashier data stale, so
					// offline is forensic; otherwise the code of what the store answered,
					// not AUTH999's "contact support".
					const code = storeRequestFailureCode(error);
					appLogger[
						isExpectedPreflightBlock(error)
							? 'debug'
							: ERROR_CATALOGUE[code].severity === 'error'
								? 'error'
								: 'warn'
					]('[stores] validation FAILED', {
						code,
						context: {
							error: errorMsg,
							userId,
							siteUrl,
						},
					});
					setError(errorMsg);
					setIsValid(false);
				}
			} finally {
				validationInProgress.current = false;
				setIsLoading(false);
			}
		};

		void validateUser();
	}, [
		httpClient,
		apiUrl,
		wpApiUrl,
		useJwtAsParam,
		useRestRouteParam,
		useProtocolHeaders,
		wcposVersion,
		siteUrl,
		userId,
		accessToken,
		wpUser,
		userDB,
		user,
		site,
		wakeTick,
	]);

	// When required data is missing the user is invalid — derived during render
	// rather than synced via setState in the effect above.
	const missingRequiredData = !apiUrl || !userId || !accessToken;

	return {
		isValid: missingRequiredData ? false : isValid,
		isLoading,
		error: missingRequiredData ? 'Missing required user or site data' : error,
	};
};
