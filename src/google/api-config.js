import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import rawFetch from 'node-fetch';
import { guardAbortedFetch } from '../util/node-fetch.js';

const fetch = guardAbortedFetch(rawFetch);

import { getRequestedSecretId, readProviderSecret, readSecret, SECRET_KEYS } from '../secrets/manager.js';
import { GEMINI_SAFETY, VERTEX_SAFETY } from '../constants.js';
import { getConfigValue } from '../util/config.js';
import { trimTrailingSlash } from '../util/primitives.js';
import {
    resolveEndpointMode,
    resolveUpstreamEndpoint,
    resolveVertexBaseUrl,
} from '../util/upstream-endpoint.js';
import { getVertexApiHost } from './vertex-host.js';

const API_MAKERSUITE = 'https://generativelanguage.googleapis.com';

// Vertex AI authentication helper functions
export async function getVertexAIAuth(request, { signal } = {}) {
    const authMode = request.body.vertexai_auth_mode || 'express';
    const { mode } = resolveEndpointMode(request.body);

    if (mode === 'reverse_proxy') {
        const proxyPassword = typeof request.body.proxy_password === 'string' ? request.body.proxy_password : '';
        return {
            authHeader: `Bearer ${proxyPassword}`,
            authType: 'proxy',
        };
    }

    if (authMode === 'express') {
        const apiKey = readProviderSecret(request, SECRET_KEYS.VERTEXAI);
        if (apiKey) {
            return {
                authHeader: `Bearer ${apiKey}`,
                apiKey,
                authType: 'express',
            };
        }
        if (mode === 'base_url') {
            return {
                authHeader: '',
                apiKey: '',
                authType: 'keyless',
            };
        }
        throw new Error('API key is required for Vertex AI Express mode');
    } else if (authMode === 'full') {
        // Get service account JSON from backend storage
        const serviceAccountJson = readProviderSecret(request, SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT);

        if (serviceAccountJson) {
            try {
                const serviceAccount = JSON.parse(serviceAccountJson);
                const projectId = getProjectIdFromServiceAccount(serviceAccount);
                const jwtToken = await generateJWTToken(serviceAccount);
                const accessToken = await getAccessToken(jwtToken, { signal });
                return {
                    authHeader: `Bearer ${accessToken}`,
                    projectId,
                    authType: 'full',
                };
            } catch (error) {
                if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
                    throw error;
                }
                console.error('Failed to authenticate with service account:', error);
                throw new Error(`Service account authentication failed: ${error.message}`);
            }
        }
        if (mode === 'base_url') {
            return {
                authHeader: '',
                apiKey: '',
                authType: 'keyless',
            };
        }
        throw new Error('Service Account JSON is required for Vertex AI Full mode');
    }

    throw new Error(`Unsupported Vertex AI authentication mode: ${authMode}`);
}

/**
 * Generates a JWT token for Google Cloud authentication using service account credentials.
 * @param {object} serviceAccount Service account JSON object
 * @returns {Promise<string>} JWT token
 */
export async function generateJWTToken(serviceAccount) {
    const now = Math.floor(Date.now() / 1000);
    const expiry = now + 3600; // 1 hour

    const header = {
        alg: 'RS256',
        typ: 'JWT',
    };

    const payload = {
        iss: serviceAccount.client_email,
        scope: 'https://www.googleapis.com/auth/cloud-platform',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: expiry,
    };

    const headerBase64 = Buffer.from(JSON.stringify(header)).toString('base64url');
    const payloadBase64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signatureInput = `${headerBase64}.${payloadBase64}`;

    // Create signature using private key
    const sign = crypto.createSign('RSA-SHA256');
    sign.update(signatureInput);
    const signature = sign.sign(serviceAccount.private_key, 'base64url');

    return `${signatureInput}.${signature}`;
}

export async function getAccessToken(jwtToken, { signal } = {}) {
    const response = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: jwtToken,
        }),
        ...(signal ? { signal } : {}),
    });

    if (!response.ok) {
        const error = await response.text();
        throw new Error(`Failed to get access token: ${error}`);
    }

    /** @type {any} */
    const data = await response.json();
    return data.access_token;
}

/**
 * Extracts the project ID from a Service Account JSON object.
 * @param {object} serviceAccount Service account JSON object
 * @returns {string} Project ID
 * @throws {Error} If project ID is not found in the service account
 */
export function getProjectIdFromServiceAccount(serviceAccount) {
    if (!serviceAccount || typeof serviceAccount !== 'object') {
        throw new Error('Invalid service account object');
    }

    const projectId = serviceAccount.project_id;
    if (!projectId || typeof projectId !== 'string') {
        throw new Error('Project ID not found in service account JSON');
    }

    return projectId;
}

/**
 * Generates Google API URL and headers based on request configuration
 * @param {import('express').Request} request Express request object
 * @param {string} model Model name to use
 * @param {string} endpoint API endpoint (default: 'generateContent')
 * @returns {Promise<{url: string, headers: object, apiName: string, baseUrl: string, safetySettings: object[]}>} URL, headers, and API name
 */
export async function getGoogleApiConfig(request, model, endpoint = 'generateContent', { signal } = {}) {
    const useVertexAi = request.body.api === 'vertexai';
    const region = request.body.vertexai_region || 'us-central1';
    const apiName = useVertexAi ? 'Google Vertex AI' : 'Google AI Studio';
    const safetySettings = [...GEMINI_SAFETY, ...(useVertexAi ? VERTEX_SAFETY : [])];

    let url;
    let baseUrl;
    let headers = {
        'Content-Type': 'application/json',
    };

    if (useVertexAi) {
        // Get endpoint origin and authentication for Vertex AI
        const { origin } = resolveVertexBaseUrl(request.body, region, getVertexApiHost);
        const { authHeader, apiKey, projectId: authProjectId, authType } = await getVertexAIAuth(request, { signal });
        baseUrl = `${origin}/v1`;

        if (authType === 'proxy') {
            // Proxy mode: use Authorization header against the preserved proxy prefix
            url = `${baseUrl}/publishers/google/models/${model}:${endpoint}`;
            headers['Authorization'] = authHeader;
        } else if (authType === 'keyless') {
            const projectId = request.body.vertexai_express_project_id;
            url = projectId
                ? `${baseUrl}/projects/${projectId}/locations/${region}/publishers/google/models/${model}:${endpoint}`
                : `${baseUrl}/publishers/google/models/${model}:${endpoint}`;
        } else if (authType === 'express') {
            // Express mode: use API key header
            const keyParam = apiKey || authHeader.replace('Bearer ', '');
            const projectId = request.body.vertexai_express_project_id;
            url = projectId
                ? `${baseUrl}/projects/${projectId}/locations/${region}/publishers/google/models/${model}:${endpoint}`
                : `${baseUrl}/publishers/google/models/${model}:${endpoint}`;
            headers['x-goog-api-key'] = keyParam;
        } else if (authType === 'full') {
            // Full mode: use project-specific URL with Authorization header
            let projectId = authProjectId;
            if (!projectId) {
                // Fallback when getVertexAIAuth is stubbed without projectId
                const serviceAccountJson = readProviderSecret(request, SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT);
                if (!serviceAccountJson) {
                    throw new Error('Vertex AI Service Account JSON is missing.');
                }

                try {
                    const serviceAccount = JSON.parse(serviceAccountJson);
                    projectId = getProjectIdFromServiceAccount(serviceAccount);
                } catch {
                    throw new Error('Failed to extract project ID from Service Account JSON.');
                }
            }
            url = `${baseUrl}/projects/${projectId}/locations/${region}/publishers/google/models/${model}:${endpoint}`;
            headers['Authorization'] = authHeader;
        }
    } else {
        // Google AI Studio
        const { mode } = resolveEndpointMode(request.body);
        const endpointConfig = resolveUpstreamEndpoint({
            source: 'makersuite',
            body: request.body,
            defaultUrl: API_MAKERSUITE,
            readSecret: () => {
                const strictSecretId = Boolean(request.body.strict_secret_id);
                if (strictSecretId) {
                    const requestedSecretId = getRequestedSecretId(request);
                    if (requestedSecretId) {
                        const requestedKey = readSecret(request.user.directories, SECRET_KEYS.MAKERSUITE, requestedSecretId);
                        if (!requestedKey) {
                            const error = /** @type {Error & { status?: number }} */ (
                                new Error(`API key for connection profile secret_id "${requestedSecretId}" was not found.`)
                            );
                            error.status = 400;
                            throw error;
                        }
                        return requestedKey;
                    }
                    if (mode === 'official') {
                        const error = /** @type {Error & { status?: number }} */ (
                            new Error('API key for the selected connection profile is missing.')
                        );
                        error.status = 400;
                        throw error;
                    }
                    return '';
                }
                return readProviderSecret(request, SECRET_KEYS.MAKERSUITE) || '';
            },
        });
        const apiUrl = trimTrailingSlash(endpointConfig.url);
        const apiKey = endpointConfig.apiKey;
        const apiVersion = getConfigValue('gemini.apiVersion', 'v1beta');
        baseUrl = `${apiUrl}/${apiVersion}`;
        url = `${baseUrl}/models/${model}:${endpoint}`;
        if (endpointConfig.mode === 'reverse_proxy' || endpointConfig.mode === 'official' || apiKey) {
            headers['x-goog-api-key'] = apiKey;
        }
    }

    return { url, headers, apiName, baseUrl, safetySettings };
}
