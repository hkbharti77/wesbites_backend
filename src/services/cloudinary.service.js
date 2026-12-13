import crypto from 'crypto';
import path from 'path';
import { v2 as cloudinary } from 'cloudinary';

const PLACEHOLDER_PATTERNS = [
  /^your_/i,
  /^placeholder/i,
  /^changeme/i,
  /^<.*>$/,
  /^replace_/i,
];

const KNOWN_ROLE_PREFIXES = ['author', 'cover', 'media', 'slide', 'resume', 'video'];

/**
 * Immutable server-controlled upload profiles.
 * Upload parameters (folder, overwrite, prefix, MIME allowlist, size limits)
 * MUST come from this server registry rather than client input.
 */
export const UPLOAD_SCOPES = Object.freeze({
  media_library: Object.freeze({
    uploadType: 'media_library',
    folder: 'gyanvaniai/cms',
    resourceType: 'auto',
    overwrite: true,
    prefix: 'media',
    allowedMimeTypes: Object.freeze([
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/svg+xml',
      'image/gif',
    ]),
    maxBytes: 10 * 1024 * 1024, // 10MB direct / 5MB server proxy enforced in media controller
    proxyMaxBytes: 5 * 1024 * 1024,
  }),
  article_cover: Object.freeze({
    uploadType: 'article_cover',
    folder: 'gyanvaniai/cms',
    resourceType: 'image',
    overwrite: true,
    prefix: 'cover',
    allowedMimeTypes: Object.freeze([
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/gif',
      'image/svg+xml',
    ]),
    maxBytes: 15 * 1024 * 1024,
    proxyMaxBytes: 5 * 1024 * 1024,
  }),
  author_avatar: Object.freeze({
    uploadType: 'author_avatar',
    folder: 'gyanvaniai/cms',
    resourceType: 'image',
    overwrite: true,
    prefix: 'author',
    allowedMimeTypes: Object.freeze([
      'image/jpeg',
      'image/png',
      'image/webp',
    ]),
    maxBytes: 10 * 1024 * 1024,
    proxyMaxBytes: 5 * 1024 * 1024,
  }),
  landing_slide: Object.freeze({
    uploadType: 'landing_slide',
    folder: 'gyanvaniai/cms',
    resourceType: 'image',
    overwrite: true,
    prefix: 'slide',
    allowedMimeTypes: Object.freeze([
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/gif',
      'image/svg+xml',
    ]),
    maxBytes: 20 * 1024 * 1024,
    proxyMaxBytes: 10 * 1024 * 1024,
  }),
  portfolio_resume: Object.freeze({
    uploadType: 'portfolio_resume',
    folder: 'portfolio_media/resumes',
    resourceType: 'auto',
    overwrite: true,
    prefix: 'resume',
    allowedMimeTypes: Object.freeze(['application/pdf']),
    maxBytes: 20 * 1024 * 1024,
    proxyMaxBytes: 20 * 1024 * 1024,
  }),
  portfolio_video: Object.freeze({
    uploadType: 'portfolio_video',
    folder: 'portfolio_media/videos',
    resourceType: 'video',
    overwrite: true,
    prefix: 'video',
    allowedMimeTypes: Object.freeze([
      'video/mp4',
      'video/webm',
      'video/quicktime',
      'video/x-msvideo',
    ]),
    maxBytes: 50 * 1024 * 1024,
    proxyMaxBytes: 50 * 1024 * 1024,
  }),
});

/**
 * Normalizes an environment string by stripping whitespace and surrounding quotes.
 */
export function cleanEnvValue(raw) {
  if (typeof raw !== 'string') {
    return { value: '', modified: false };
  }
  const trimmed = raw.trim();
  let cleaned = trimmed;
  if (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'")))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return {
    value: cleaned,
    modified: cleaned !== raw,
  };
}

export function isPlaceholderCredential(val) {
  if (!val || typeof val !== 'string') return true;
  const trimmed = val.trim();
  if (!trimmed) return true;
  return PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function maskApiKey(apiKey) {
  if (!apiKey || typeof apiKey !== 'string') return '(none)';
  if (apiKey.length <= 4) return '****';
  return `***${apiKey.slice(-4)}`;
}

export function fingerprintSecret(secret) {
  if (!secret || typeof secret !== 'string') return '(none)';
  return crypto.createHash('sha256').update(secret).digest('hex').slice(0, 8);
}

/**
 * Parses a cloudinary://API_KEY:API_SECRET@CLOUD_NAME connection URI safely.
 */
export function parseCloudinaryUrl(rawUrl) {
  const { value, modified } = cleanEnvValue(rawUrl);
  if (!value || isPlaceholderCredential(value)) {
    return null;
  }

  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'cloudinary:') {
      return { valid: false, error: 'CLOUDINARY_URL must use the cloudinary:// scheme.', modified };
    }
    const cloudName = cleanEnvValue(parsed.hostname).value;
    const apiKey = cleanEnvValue(decodeURIComponent(parsed.username || '')).value;
    const apiSecret = cleanEnvValue(decodeURIComponent(parsed.password || '')).value;

    if (
      isPlaceholderCredential(cloudName) ||
      isPlaceholderCredential(apiKey) ||
      isPlaceholderCredential(apiSecret)
    ) {
      return {
        valid: false,
        error: 'CLOUDINARY_URL is missing valid cloud_name, api_key, or api_secret.',
        modified,
      };
    }

    return {
      valid: true,
      cloudName,
      apiKey,
      apiSecret,
      hasQueryParams: Boolean(parsed.search),
      modified,
    };
  } catch {
    return { valid: false, error: 'CLOUDINARY_URL could not be parsed as a valid URL.', modified };
  }
}

/**
 * Resolves, sanitizes, and cross-validates Cloudinary credentials from environment variables.
 * Never exposes apiSecret in logs or diagnostic summaries.
 */
export function resolveCloudinaryCredentials(env = process.env, { configureSdk = true } = {}) {
  const warnings = [];

  const cloudNameClean = cleanEnvValue(env.CLOUDINARY_CLOUD_NAME);
  const apiKeyClean = cleanEnvValue(env.CLOUDINARY_API_KEY);
  const apiSecretClean = cleanEnvValue(env.CLOUDINARY_API_SECRET);
  const parsedUrl = parseCloudinaryUrl(env.CLOUDINARY_URL);

  if (cloudNameClean.modified) warnings.push('CLOUDINARY_CLOUD_NAME had leading/trailing whitespace or quotes trimmed.');
  if (apiKeyClean.modified) warnings.push('CLOUDINARY_API_KEY had leading/trailing whitespace or quotes trimmed.');
  if (apiSecretClean.modified) warnings.push('CLOUDINARY_API_SECRET had leading/trailing whitespace or quotes trimmed.');
  if (parsedUrl?.modified) warnings.push('CLOUDINARY_URL had leading/trailing whitespace or quotes trimmed.');
  if (parsedUrl?.hasQueryParams) warnings.push('CLOUDINARY_URL contains query parameters; explicit per-call credentials will take precedence.');

  const explicitPresent =
    !isPlaceholderCredential(cloudNameClean.value) ||
    !isPlaceholderCredential(apiKeyClean.value) ||
    !isPlaceholderCredential(apiSecretClean.value);

  const explicitComplete =
    !isPlaceholderCredential(cloudNameClean.value) &&
    !isPlaceholderCredential(apiKeyClean.value) &&
    !isPlaceholderCredential(apiSecretClean.value);

  if (explicitPresent && !explicitComplete && !parsedUrl?.valid) {
    return {
      ready: false,
      code: 'CLOUDINARY_INCOMPLETE_ENV',
      error: 'Incomplete Cloudinary environment variables. CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET must all be set.',
      warnings,
      diagnostics: {
        hasCloudName: !isPlaceholderCredential(cloudNameClean.value),
        hasApiKey: !isPlaceholderCredential(apiKeyClean.value),
        hasApiSecret: !isPlaceholderCredential(apiSecretClean.value),
        hasValidCloudinaryUrl: false,
      },
    };
  }

  // Verify explicit vars and CLOUDINARY_URL belong to the exact same Cloudinary environment
  if (explicitComplete && parsedUrl?.valid) {
    const mismatches = [];
    if (cloudNameClean.value !== parsedUrl.cloudName) mismatches.push('cloud_name');
    if (apiKeyClean.value !== parsedUrl.apiKey) mismatches.push('api_key');
    if (apiSecretClean.value !== parsedUrl.apiSecret) mismatches.push('api_secret');

    if (mismatches.length > 0) {
      return {
        ready: false,
        code: 'CLOUDINARY_ENV_MISMATCH',
        error: `Cloudinary credential mismatch detected between explicit env vars and CLOUDINARY_URL (${mismatches.join(', ')}). Ensure all variables belong to the same Cloudinary product environment.`,
        warnings,
        diagnostics: {
          mismatches,
          explicit: {
            cloudName: cloudNameClean.value,
            apiKeyMasked: maskApiKey(apiKeyClean.value),
            secretFingerprint: fingerprintSecret(apiSecretClean.value),
            secretLength: apiSecretClean.value.length,
          },
          cloudinaryUrl: {
            cloudName: parsedUrl.cloudName,
            apiKeyMasked: maskApiKey(parsedUrl.apiKey),
            secretFingerprint: fingerprintSecret(parsedUrl.apiSecret),
            secretLength: parsedUrl.apiSecret.length,
          },
        },
      };
    }
  }

  let resolved = null;
  let source = null;

  if (explicitComplete) {
    resolved = {
      cloudName: cloudNameClean.value,
      apiKey: apiKeyClean.value,
      apiSecret: apiSecretClean.value,
    };
    source = parsedUrl?.valid ? 'explicit+url_verified' : 'explicit_env';
  } else if (parsedUrl?.valid) {
    if (explicitPresent) {
      warnings.push('Partial explicit Cloudinary env vars ignored in favor of valid CLOUDINARY_URL.');
    }
    resolved = {
      cloudName: parsedUrl.cloudName,
      apiKey: parsedUrl.apiKey,
      apiSecret: parsedUrl.apiSecret,
    };
    source = 'cloudinary_url';
  }

  if (!resolved) {
    return {
      ready: false,
      code: 'CLOUDINARY_NOT_CONFIGURED',
      error: parsedUrl?.valid === false
        ? parsedUrl.error
        : 'Cloudinary environment variables (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET) are missing or invalid.',
      warnings,
      diagnostics: {
        hasCloudName: !isPlaceholderCredential(cloudNameClean.value),
        hasApiKey: !isPlaceholderCredential(apiKeyClean.value),
        hasApiSecret: !isPlaceholderCredential(apiSecretClean.value),
        hasValidCloudinaryUrl: false,
      },
    };
  }

  if (configureSdk) {
    // Pass an object (never a raw URL string, which cloudinary.config() treats as a key lookup)
    // and clear query-derived config keys by resetting signature overrides explicitly.
    cloudinary.config({
      cloud_name: resolved.cloudName,
      api_key: resolved.apiKey,
      api_secret: resolved.apiSecret,
      secure: true,
    });
  }

  if (warnings.length > 0) {
    console.warn(`[Cloudinary Config] ${warnings.join(' | ')}`);
  }

  return {
    ready: true,
    cloudName: resolved.cloudName,
    apiKey: resolved.apiKey,
    apiSecret: resolved.apiSecret,
    source,
    warnings,
    diagnostics: {
      cloudName: resolved.cloudName,
      apiKeyMasked: maskApiKey(resolved.apiKey),
      secretFingerprint: fingerprintSecret(resolved.apiSecret),
      secretLength: resolved.apiSecret.length,
      source,
    },
  };
}

export function getUploadScope(uploadType = 'media_library') {
  const key = typeof uploadType === 'string' ? uploadType.trim().toLowerCase() : 'media_library';
  return UPLOAD_SCOPES[key] || null;
}

/**
 * Sanitizes an arbitrary filename into a Cloudinary-safe slug segment:
 * - Strips path directories and file extensions
 * - Removes misleading/duplicate asset-type prefixes (e.g. strips `author-` from cover uploads)
 * - Truncates BEFORE trimming leading/trailing separators so trailing `_` never survives
 */
export function sanitizeFilenameBase(originalName = 'upload', { maxLength = 40, stripRolePrefixes = false, ownPrefix = '' } = {}) {
  const rawName = typeof originalName === 'string' && originalName.trim() ? originalName.trim() : 'upload';
  const baseOnly = path.basename(rawName);
  const withoutExt = baseOnly.replace(/\.[^/.]+$/, '');

  let normalized = withoutExt
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  if (stripRolePrefixes) {
    const prefixRegex = new RegExp(`^(?:${KNOWN_ROLE_PREFIXES.join('|')})[-_]+`, 'i');
    while (prefixRegex.test(normalized)) {
      normalized = normalized.replace(prefixRegex, '');
    }
  } else if (ownPrefix) {
    const duplicateRegex = new RegExp(`^(?:${ownPrefix}[-_]+)+`, 'i');
    normalized = normalized.replace(duplicateRegex, '');
  }

  let slug = normalized
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/-+/g, '-')
    .replace(/^[_-]+|[_-]+$/g, '');

  if (slug.length > maxLength) {
    slug = slug.slice(0, maxLength).replace(/^[_-]+|[_-]+$/g, '');
  }

  return slug || 'asset';
}

/**
 * Generates deterministic, prefix-isolated public_id for Cloudinary without trailing underscores.
 */
export function buildUploadPublicId(uploadType, originalName, timestampMs = Date.now()) {
  const scope = getUploadScope(uploadType);
  if (!scope) {
    throw new Error(`Unsupported uploadType '${uploadType}'.`);
  }

  const cleanBase = sanitizeFilenameBase(originalName, {
    maxLength: 36,
    stripRolePrefixes: true,
    ownPrefix: scope.prefix,
  });

  const prefixSegment = scope.prefix ? `${scope.prefix}-` : '';
  const publicId = `${timestampMs}-${prefixSegment}${cleanBase}`.replace(/[_-]+$/g, '');

  return {
    publicId,
    cleanBase,
    scope,
  };
}

/**
 * Converts SDK build_upload_params output into exact multipart string values so
 * the client FormData matches Cloudinary's string-to-sign 1:1 (e.g. overwrite: 1 -> "1").
 */
export function serializeMultipartParams(signedParams) {
  const serialized = {};
  for (const [key, value] of Object.entries(signedParams || {})) {
    if (value === null || value === undefined || value === '') continue;
    serialized[key] = Array.isArray(value) ? value.join(',') : String(value);
  }
  return serialized;
}

/**
 * Emits structured Cloudinary diagnostic logs without ever exposing api_secret.
 */
export function logSafeCloudinaryEvent(level, event, details = {}) {
  const sanitizedDetails = { ...details };
  delete sanitizedDetails.apiSecret;
  delete sanitizedDetails.api_secret;
  delete sanitizedDetails.cloudinaryUrl;
  delete sanitizedDetails.CLOUDINARY_URL;
  delete sanitizedDetails.CLOUDINARY_API_SECRET;

  const logger = level === 'error' ? console.error : level === 'warn' ? console.warn : console.info;
  logger(`[Cloudinary:${event}]`, JSON.stringify(sanitizedDetails));
}

/**
 * Generates an authenticated Cloudinary upload signature and matching multipart upload parameters
 * using only the official Cloudinary Node SDK (`build_upload_params` + `api_sign_request`).
 *
 * Why `build_upload_params` matters:
 * Cloudinary's SDK normalizes booleans (`overwrite: true` -> `1`) BEFORE hashing. Signing with
 * `overwrite: true` directly via `api_sign_request` produces `overwrite=true`, which mismatches a
 * client/SDK payload sending `overwrite=1`. Normalizing with `build_upload_params` first and
 * returning exact serialized strings ensures 100% backend-to-multipart parity.
 */
export function createSignedUploadPayload(
  {
    uploadType = 'media_library',
    originalName = 'upload',
    mimeType = '',
    fileSize = null,
    fixedTimestamp = null,
    timestampMs = null,
  } = {},
  env = process.env
) {
  const scope = getUploadScope(uploadType);
  if (!scope) {
    const err = new Error(`Unsupported uploadType '${uploadType}'.`);
    err.statusCode = 400;
    err.code = 'INVALID_UPLOAD_TYPE';
    throw err;
  }

  const normalizedMime = typeof mimeType === 'string' ? mimeType.trim().toLowerCase() : '';
  if (normalizedMime && !scope.allowedMimeTypes.includes(normalizedMime)) {
    const err = new Error(
      `MIME type '${normalizedMime}' is not allowed for '${scope.uploadType}'. Allowed: ${scope.allowedMimeTypes.join(', ')}`
    );
    err.statusCode = 400;
    err.code = 'UNSUPPORTED_MIME_TYPE';
    throw err;
  }

  if (typeof fileSize === 'number' && Number.isFinite(fileSize)) {
    if (fileSize <= 0) {
      const err = new Error('File size must be greater than 0 bytes.');
      err.statusCode = 400;
      err.code = 'INVALID_FILE_SIZE';
      throw err;
    }
    if (fileSize > scope.maxBytes) {
      const limitMb = Math.round(scope.maxBytes / (1024 * 1024));
      const err = new Error(`File size exceeds ${limitMb}MB limit for '${scope.uploadType}'.`);
      err.statusCode = 400;
      err.code = 'FILE_TOO_LARGE';
      throw err;
    }
  }

  const creds = resolveCloudinaryCredentials(env);
  if (!creds.ready) {
    const err = new Error(creds.error);
    err.statusCode = 502;
    err.code = creds.code || 'CLOUDINARY_NOT_CONFIGURED';
    err.diagnostics = creds.diagnostics;
    throw err;
  }

  // Generate timestamp ONCE per signed upload transaction
  const timestamp = Number.isInteger(fixedTimestamp) && fixedTimestamp > 0
    ? fixedTimestamp
    : cloudinary.utils.timestamp();
  const effectiveNowMs = Number.isInteger(timestampMs) && timestampMs > 0
    ? timestampMs
    : timestamp * 1000 + (Date.now() % 1000);

  const { publicId, cleanBase } = buildUploadPublicId(scope.uploadType, originalName, effectiveNowMs);
  const resourceType = normalizedMime === 'image/svg+xml' ? 'image' : scope.resourceType;

  // Normalize signable upload parameters through official Cloudinary SDK
  const rawSdkParams = cloudinary.utils.build_upload_params({
    folder: scope.folder,
    public_id: publicId,
    overwrite: scope.overwrite,
    timestamp,
  });
  const sdkParams = cloudinary.utils.clear_blank(rawSdkParams);
  const multipartParams = serializeMultipartParams(sdkParams);

  // Use official Cloudinary SDK signature generation with verified API secret
  const signature = cloudinary.utils.api_sign_request(sdkParams, creds.apiSecret);
  const uploadUrl = `https://api.cloudinary.com/v1_1/${creds.cloudName}/${resourceType}/upload`;

  logSafeCloudinaryEvent('info', 'SIGN_UPLOAD', {
    ...creds.diagnostics,
    uploadType: scope.uploadType,
    resourceType,
    params: multipartParams,
    signaturePrefix: `${signature.slice(0, 8)}...`,
  });

  return {
    cloudName: creds.cloudName,
    apiKey: creds.apiKey,
    resourceType,
    uploadType: scope.uploadType,
    uploadUrl,
    signature,
    timestamp,
    timestampMs: effectiveNowMs,
    cleanBase,
    publicId,
    folder: scope.folder,
    params: multipartParams,
    sdkParams,
    credentialDiagnostics: creds.diagnostics,
  };
}

/**
 * Uploads a data URI payload server-side to Cloudinary using the exact same verified credentials,
 * sanitized public_id, single timestamp, and SDK parameters as client direct uploads.
 */
export async function uploadDataUriToCloudinary(
  {
    dataUri,
    uploadType = 'media_library',
    originalName = 'upload',
    mimeType = '',
    fixedTimestamp = null,
    timestampMs = null,
    timeoutMs = 60000,
  },
  env = process.env
) {
  const signed = createSignedUploadPayload(
    {
      uploadType,
      originalName,
      mimeType,
      fixedTimestamp,
      timestampMs,
    },
    env
  );

  const creds = resolveCloudinaryCredentials(env);
  if (!creds.ready) {
    const err = new Error(creds.error);
    err.statusCode = 502;
    err.code = creds.code || 'CLOUDINARY_NOT_CONFIGURED';
    throw err;
  }

  try {
    const result = await cloudinary.uploader.upload(dataUri, {
      cloud_name: creds.cloudName,
      api_key: creds.apiKey,
      api_secret: creds.apiSecret,
      secure: true,
      folder: signed.folder,
      public_id: signed.publicId,
      resource_type: signed.resourceType,
      overwrite: UPLOAD_SCOPES[signed.uploadType].overwrite,
      timestamp: signed.timestamp,
      timeout: timeoutMs,
    });

    logSafeCloudinaryEvent('info', 'UPLOAD_SUCCESS', {
      ...creds.diagnostics,
      uploadType: signed.uploadType,
      publicId: result?.public_id,
      version: result?.version,
      bytes: result?.bytes,
    });

    return {
      result,
      signed,
    };
  } catch (cldErr) {
    logSafeCloudinaryEvent('error', 'UPLOAD_FAILED', {
      ...creds.diagnostics,
      uploadType: signed.uploadType,
      httpCode: cldErr?.http_code,
      message: cldErr?.message,
      signedParams: signed.params,
    });
    throw cldErr;
  }
}

/**
 * Validates that a completed Cloudinary upload URL & public_id belong to the configured
 * Cloudinary cloud environment and authorized server-controlled folder/prefix scope.
 */
export function validateCompletedUploadAsset(
  { secureUrl, publicId, assetFolder = '', scope },
  env = process.env
) {
  const creds = resolveCloudinaryCredentials(env);
  if (!creds.ready) {
    return {
      ok: false,
      statusCode: 502,
      code: creds.code || 'CLOUDINARY_NOT_CONFIGURED',
      error: creds.error || 'Cloudinary configuration unavailable.',
    };
  }

  if (!secureUrl || typeof secureUrl !== 'string' || !publicId || typeof publicId !== 'string') {
    return {
      ok: false,
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      error: 'secureUrl and publicId from Cloudinary upload response are required.',
    };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(secureUrl);
  } catch {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_URL',
      error: 'Invalid secureUrl format.',
    };
  }

  if (
    parsedUrl.protocol !== 'https:' ||
    parsedUrl.hostname !== 'res.cloudinary.com' ||
    !parsedUrl.pathname.startsWith(`/${creds.cloudName}/`)
  ) {
    return {
      ok: false,
      statusCode: 400,
      code: 'UNTRUSTED_ASSET_URL',
      error: 'Asset URL does not match configured Cloudinary environment.',
    };
  }

  if (publicId.includes('..') || !scope) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_PUBLIC_ID',
      error: 'Asset public_id is invalid for the authorized folder scope.',
    };
  }

  const expectedPrefixPattern = new RegExp(`(?:^|/)\\d+-${scope.prefix}-[a-z0-9_-]+$`);
  const matchesFixedFolder = publicId.startsWith(`${scope.folder}/`) && expectedPrefixPattern.test(publicId);
  const matchesDynamicFolder = assetFolder === scope.folder && expectedPrefixPattern.test(publicId);

  if (!matchesFixedFolder && !matchesDynamicFolder) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_PUBLIC_ID',
      error: `Asset public_id '${publicId}' does not match authorized folder '${scope.folder}' and prefix '${scope.prefix}-'.`,
    };
  }

  return { ok: true, creds };
}

/**
 * Safely deletes a Cloudinary asset by public_id or full Cloudinary URL.
 */
export async function destroyCloudinaryAssetByRef(
  publicIdOrUrl,
  { resourceType = 'image' } = {},
  env = process.env
) {
  if (!publicIdOrUrl || typeof publicIdOrUrl !== 'string') return false;

  const creds = resolveCloudinaryCredentials(env);
  if (!creds.ready) return false;

  let publicId = publicIdOrUrl;
  if (publicIdOrUrl.includes('cloudinary.com')) {
    const match = publicIdOrUrl.match(/\/upload\/(?:v\d+\/)?([^\.]+)/);
    if (match && match[1]) {
      publicId = match[1];
    }
  }

  try {
    const res = await cloudinary.uploader.destroy(publicId, {
      cloud_name: creds.cloudName,
      api_key: creds.apiKey,
      api_secret: creds.apiSecret,
      resource_type: resourceType,
    });
    console.log(`[Cloudinary GC] Destroyed asset: ${publicId} (result: ${res.result})`);
    return res.result === 'ok';
  } catch (err) {
    console.warn(`[Cloudinary GC Warning for ${publicId}]:`, err.message);
    return false;
  }
}

export default {
  UPLOAD_SCOPES,
  cleanEnvValue,
  isPlaceholderCredential,
  maskApiKey,
  fingerprintSecret,
  parseCloudinaryUrl,
  resolveCloudinaryCredentials,
  getUploadScope,
  sanitizeFilenameBase,
  buildUploadPublicId,
  serializeMultipartParams,
  logSafeCloudinaryEvent,
  createSignedUploadPayload,
  uploadDataUriToCloudinary,
  validateCompletedUploadAsset,
  destroyCloudinaryAssetByRef,
};
