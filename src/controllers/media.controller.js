import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { ObjectId } from 'mongodb';
import { getDb } from '../db/connection.js';
import { logAuditEvent } from '../services/audit.service.js';
import {
  resolveCloudinaryCredentials,
  createSignedUploadPayload,
  uploadDataUriToCloudinary,
  validateCompletedUploadAsset,
  destroyCloudinaryAssetByRef,
  sanitizeFilenameBase,
  getUploadScope,
} from '../services/cloudinary.service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UPLOADS_DIR = path.resolve(__dirname, '../../uploads/cms');

const ALLOWED_CMS_UPLOAD_TYPES = new Set([
  'media_library',
  'article_cover',
  'author_avatar',
  'landing_slide',
]);

/**
 * Safely destroys an asset on Cloudinary by publicId or URL
 */
export async function destroyCloudinaryAsset(publicIdOrUrl) {
  return destroyCloudinaryAssetByRef(publicIdOrUrl);
}

// Ensure local upload directory exists
async function ensureUploadsDir() {
  try {
    await fs.mkdir(UPLOADS_DIR, { recursive: true });
  } catch (err) {
    console.error('Failed to create upload directory:', err);
  }
}
ensureUploadsDir();

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/svg+xml',
  'image/gif',
]);

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MB

function validateFileSignature(buffer, mimeType) {
  if (!buffer || buffer.length < 4) return false;

  if (mimeType === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === 'image/png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  if (mimeType === 'image/gif') {
    const header = buffer.slice(0, 4).toString('ascii');
    return header === 'GIF8';
  }
  if (mimeType === 'image/webp') {
    const riff = buffer.slice(0, 4).toString('ascii');
    const webp = buffer.length >= 12 ? buffer.slice(8, 12).toString('ascii') : '';
    return riff === 'RIFF' && webp === 'WEBP';
  }
  if (mimeType === 'image/svg+xml') {
    const text = buffer.toString('utf8').toLowerCase();
    // Must contain basic SVG markup
    if (!text.includes('<svg') && !text.includes('<?xml')) return false;
    // Disallow script execution, XML entities, and dangerous event handlers
    const dangerousPatterns = [
      /<script\b/i,
      /\bon[a-z]+\s*=/i, // onload, onerror, onclick, etc.
      /javascript:/i,
      /<!entity/i,
      /<foreignobject/i,
    ];
    for (const pattern of dangerousPatterns) {
      if (pattern.test(text)) return false;
    }
    return true;
  }
  return false;
}

export async function getMedia(req, res) {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 24));
    const skip = (page - 1) * limit;

    const db = getDb();
    const mediaCol = db.collection('cms_media');

    const [mediaItems, total] = await Promise.all([
      mediaCol.find({}).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      mediaCol.countDocuments({}),
    ]);

    return res.status(200).json({
      media: mediaItems.map(m => ({
        id: m._id.toString(),
        filename: m.filename,
        originalName: m.originalName,
        mimeType: m.mimeType,
        size: m.size,
        url: m.url,
        altText: m.altText || '',
        uploadType: m.uploadType || 'media_library',
        createdAt: m.createdAt,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    console.error('Get Media Error:', err);
    return res.status(500).json({ error: 'Failed to retrieve media library.', code: 'SERVER_ERROR' });
  }
}

/**
 * Issues a server-signed Cloudinary upload payload with server-controlled folder,
 * normalized overwrite flag ("1"), sanitized public_id, and single timestamp.
 * POST /api/admin/media/signature
 */
export async function getUploadSignature(req, res) {
  try {
    const {
      uploadType = 'media_library',
      originalName = 'upload.webp',
      mimeType = '',
      fileSize = null,
    } = req.body || {};

    const normalizedType = typeof uploadType === 'string' ? uploadType.trim().toLowerCase() : 'media_library';
    if (!ALLOWED_CMS_UPLOAD_TYPES.has(normalizedType)) {
      return res.status(400).json({
        error: `Upload type '${uploadType}' is not permitted on CMS media signature endpoint.`,
        code: 'INVALID_UPLOAD_TYPE',
      });
    }

    const signed = createSignedUploadPayload({
      uploadType: normalizedType,
      originalName,
      mimeType,
      fileSize: fileSize != null ? Number(fileSize) : null,
    });

    return res.status(200).json({
      cloudName: signed.cloudName,
      apiKey: signed.apiKey,
      resourceType: signed.resourceType,
      uploadType: signed.uploadType,
      uploadUrl: signed.uploadUrl,
      signature: signed.signature,
      timestamp: signed.timestamp,
      publicId: signed.publicId,
      folder: signed.folder,
      params: signed.params,
    });
  } catch (err) {
    const status = err.statusCode || 500;
    return res.status(status).json({
      error: err.message || 'Failed to generate upload signature.',
      code: err.code || 'SIGNATURE_ERROR',
      ...(err.diagnostics ? { diagnostics: err.diagnostics } : {}),
    });
  }
}

/**
 * Registers a completed direct Cloudinary multipart upload in the CMS media library.
 * POST /api/admin/media/complete
 */
export async function completeSignedUpload(req, res) {
  try {
    const {
      secureUrl,
      publicId,
      assetFolder = '',
      bytes = 0,
      mimeType = 'image/webp',
      originalName = 'upload.webp',
      altText = '',
      uploadType = 'media_library',
    } = req.body || {};

    const normalizedType = typeof uploadType === 'string' ? uploadType.trim().toLowerCase() : 'media_library';
    const scope = getUploadScope(normalizedType);
    if (!ALLOWED_CMS_UPLOAD_TYPES.has(normalizedType) || !scope) {
      return res.status(400).json({
        error: `Unsupported uploadType '${uploadType}'.`,
        code: 'INVALID_UPLOAD_TYPE',
      });
    }

    const validation = validateCompletedUploadAsset({
      secureUrl,
      publicId,
      assetFolder,
      scope,
    });
    if (!validation.ok) {
      return res.status(validation.statusCode).json({
        error: validation.error,
        code: validation.code,
      });
    }

    const cleanMime = typeof mimeType === 'string' && ALLOWED_MIME_TYPES.has(mimeType.toLowerCase())
      ? mimeType.toLowerCase()
      : 'image/webp';
    const extMap = {
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/webp': '.webp',
      'image/svg+xml': '.svg',
      'image/gif': '.gif',
    };
    const safeBase = sanitizeFilenameBase(originalName, {
      maxLength: 36,
      stripRolePrefixes: normalizedType !== 'media_library',
      ownPrefix: scope.prefix,
    });
    const safeFilename = `${safeBase}_${crypto.randomBytes(4).toString('hex')}${extMap[cleanMime] || '.webp'}`;

    const db = getDb();
    const mediaCol = db.collection('cms_media');

    const userId = req.user?.id;
    const uploadedByDoc = {
      id: (userId && ObjectId.isValid(userId)) ? new ObjectId(userId) : (userId || 'admin'),
      name: req.user?.name || 'Administrator',
      email: req.user?.email || 'admin@gyanvaniai.com',
    };

    const parsedBytes = Math.max(0, Number(bytes) || 0);
    const mediaDoc = {
      filename: safeFilename,
      originalName,
      mimeType: cleanMime,
      size: parsedBytes,
      url: secureUrl,
      storage: 'cloudinary',
      cloudinaryPublicId: publicId,
      uploadType: normalizedType,
      altText: typeof altText === 'string' ? altText.trim() : '',
      uploadedBy: uploadedByDoc,
      createdAt: new Date(),
    };

    const result = await mediaCol.insertOne(mediaDoc);

    await logAuditEvent({
      actorUserId: req.user?.id,
      actorEmail: req.user?.email,
      action: 'MEDIA_UPLOADED',
      targetType: 'MEDIA',
      targetId: result.insertedId.toString(),
      targetName: safeFilename,
      metadata: {
        mimeType: cleanMime,
        size: parsedBytes,
        url: secureUrl,
        storage: 'cloudinary',
        uploadType: normalizedType,
        cloudinaryPublicId: publicId,
      },
      ipAddress: req.ip || req.headers?.['x-forwarded-for'],
      userAgent: req.headers?.['user-agent'],
    });

    return res.status(201).json({
      message: 'Media uploaded successfully.',
      media: {
        id: result.insertedId.toString(),
        ...mediaDoc,
      },
    });
  } catch (err) {
    console.error('Complete Signed Upload Error:', err);
    return res.status(500).json({
      error: err.message || 'Failed to register uploaded media.',
      code: err.code || 'SERVER_ERROR',
    });
  }
}

export async function uploadMedia(req, res) {
  try {
    await ensureUploadsDir();
    const {
      fileData,
      originalName = 'upload.webp',
      altText = '',
      uploadType = 'media_library',
    } = req.body || {};

    const normalizedType = typeof uploadType === 'string' ? uploadType.trim().toLowerCase() : 'media_library';
    const scope = getUploadScope(normalizedType);
    if (!ALLOWED_CMS_UPLOAD_TYPES.has(normalizedType) || !scope) {
      return res.status(400).json({
        error: `Upload type '${uploadType}' is not permitted on CMS media upload endpoint.`,
        code: 'INVALID_UPLOAD_TYPE',
      });
    }

    if (!fileData || typeof fileData !== 'string') {
      return res.status(400).json({
        error: 'File payload is required (base64 data URI).',
        code: 'VALIDATION_ERROR',
      });
    }

    // Match data URI pattern: data:image/png;base64,....
    const matches = fileData.match(/^data:([a-zA-Z0-9]+\/[a-zA-Z0-9-.+]+);base64,(.+)$/);
    if (!matches || matches.length !== 3) {
      return res.status(400).json({
        error: 'Invalid file format. Must be a valid image base64 data URI.',
        code: 'INVALID_FILE_DATA',
      });
    }

    const mimeType = matches[1].toLowerCase();
    const base64Data = matches[2];

    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      return res.status(400).json({
        error: `MIME type '${mimeType}' is not supported. Allowed: ${Array.from(ALLOWED_MIME_TYPES).join(', ')}`,
        code: 'UNSUPPORTED_MIME_TYPE',
      });
    }

    const buffer = Buffer.from(base64Data, 'base64');
    if (buffer.length > MAX_FILE_SIZE) {
      return res.status(400).json({
        error: `File size exceeds the 5MB maximum limit (${(buffer.length / 1024 / 1024).toFixed(2)} MB).`,
        code: 'FILE_TOO_LARGE',
      });
    }

    // Cryptographic Magic Byte Signature & Content Verification
    const isSignatureValid = validateFileSignature(buffer, mimeType);
    if (!isSignatureValid) {
      return res.status(400).json({
        error: `File content failed binary signature verification for MIME type '${mimeType}'.`,
        code: 'INVALID_FILE_SIGNATURE',
      });
    }

    // Determine extension
    const extMap = {
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/webp': '.webp',
      'image/svg+xml': '.svg',
      'image/gif': '.gif',
    };
    const ext = extMap[mimeType] || '.webp';

    const safeBase = sanitizeFilenameBase(originalName, {
      maxLength: 30,
      stripRolePrefixes: normalizedType !== 'media_library',
      ownPrefix: scope.prefix,
    });
    const randomHex = crypto.randomBytes(8).toString('hex');
    const safeFilename = `${safeBase}_${randomHex}${ext}`;

    let finalUrl = '';
    let storageType = 'local';
    let cloudinaryPublicId = null;
    let cloudinaryError = null;

    // Check Cloudinary client configuration & environment consistency
    const cld = resolveCloudinaryCredentials();
    if (cld.code === 'CLOUDINARY_ENV_MISMATCH') {
      return res.status(502).json({
        error: `Media upload failed: ${cld.error}`,
        code: cld.code,
        diagnostics: cld.diagnostics,
      });
    }

    if (cld.ready) {
      try {
        const dataUri = `data:${mimeType};base64,${base64Data}`;
        const { result: uploadResult } = await uploadDataUriToCloudinary({
          dataUri,
          uploadType: normalizedType,
          originalName,
          mimeType,
        });

        if (uploadResult && uploadResult.secure_url) {
          finalUrl = uploadResult.secure_url;
          storageType = 'cloudinary';
          cloudinaryPublicId = uploadResult.public_id;
        }
      } catch (cldErr) {
        cloudinaryError = cldErr;
        console.error('Cloudinary upload warning:', cldErr.message, cldErr.http_code);
        // Never mask Cloudinary signature/auth rejections behind local storage fallback
        if (cldErr?.http_code === 400 || cldErr?.http_code === 401 || /invalid signature/i.test(cldErr?.message || '')) {
          return res.status(502).json({
            error: `Media upload failed: ${cldErr.message}`,
            code: /invalid signature/i.test(cldErr?.message || '') ? 'CLOUDINARY_SIGNATURE_ERROR' : 'CLOUDINARY_AUTH_ERROR',
          });
        }
      }
    }

    // Local Storage Fallback if Cloudinary not enabled or transient network unavailable
    if (!finalUrl) {
      try {
        await ensureUploadsDir();
        const filePath = path.join(UPLOADS_DIR, safeFilename);

        // Path Traversal Security Verification
        if (!filePath.startsWith(UPLOADS_DIR)) {
          return res.status(400).json({ error: 'Path traversal attempt detected and blocked.', code: 'INVALID_PATH' });
        }

        await fs.writeFile(filePath, buffer);
        const host = typeof req.get === 'function' ? req.get('host') : null;
        if (host) {
          const protocol = req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
          finalUrl = `${protocol}://${host}/uploads/cms/${safeFilename}`;
        } else {
          finalUrl = `/uploads/cms/${safeFilename}`;
        }
        storageType = 'local';
      } catch (fsErr) {
        console.error('Local filesystem storage failed:', fsErr);
        const detailedMsg = cloudinaryError?.message
          ? `Media upload failed: ${cloudinaryError.message}`
          : (cld.error || 'Media upload failed: Cloudinary environment variables (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET) are missing or invalid in server environment.');
        return res.status(502).json({
          error: detailedMsg,
          code: 'STORAGE_UNAVAILABLE',
          details: cloudinaryError?.message || fsErr.message,
        });
      }
    }

    const db = getDb();
    const mediaCol = db.collection('cms_media');

    const userId = req.user?.id;
    const uploadedByDoc = {
      id: (userId && ObjectId.isValid(userId)) ? new ObjectId(userId) : (userId || 'admin'),
      name: req.user?.name || 'Administrator',
      email: req.user?.email || 'admin@gyanvaniai.com',
    };

    const mediaDoc = {
      filename: safeFilename,
      originalName,
      mimeType,
      size: buffer.length,
      url: finalUrl,
      storage: storageType,
      cloudinaryPublicId,
      uploadType: normalizedType,
      altText: altText.trim(),
      uploadedBy: uploadedByDoc,
      createdAt: new Date(),
    };

    const result = await mediaCol.insertOne(mediaDoc);

    await logAuditEvent({
      actorUserId: req.user?.id,
      actorEmail: req.user?.email,
      action: 'MEDIA_UPLOADED',
      targetType: 'MEDIA',
      targetId: result.insertedId.toString(),
      targetName: safeFilename,
      metadata: { mimeType, size: buffer.length, url: finalUrl, storage: storageType },
      ipAddress: req.ip || req.headers?.['x-forwarded-for'],
      userAgent: req.headers?.['user-agent'],
    });

    return res.status(201).json({
      message: 'Media uploaded successfully.',
      media: {
        id: result.insertedId.toString(),
        ...mediaDoc,
      },
    });
  } catch (err) {
    console.error('Upload Media Error:', err);
    return res.status(500).json({
      error: err.message || 'Failed to upload media.',
      code: err.code || 'SERVER_ERROR'
    });
  }
}

export async function deleteMedia(req, res) {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid media ID.', code: 'INVALID_ID' });
    }

    const db = getDb();
    const mediaCol = db.collection('cms_media');

    const media = await mediaCol.findOne({ _id: new ObjectId(id) });
    if (!media) {
      return res.status(404).json({ error: 'Media not found.', code: 'NOT_FOUND' });
    }

    // If Cloudinary asset, destroy on Cloudinary
    if (media.storage === 'cloudinary' && media.cloudinaryPublicId) {
      await destroyCloudinaryAssetByRef(media.cloudinaryPublicId);
    } else if (media.filename) {
      // Local file unlink
      try {
        const filePath = path.join(UPLOADS_DIR, media.filename);
        await fs.unlink(filePath);
      } catch (fsErr) {
        console.warn(`File unlink notice for ${media.filename}:`, fsErr.message);
      }
    }

    await mediaCol.deleteOne({ _id: new ObjectId(id) });

    await logAuditEvent({
      req,
      action: 'MEDIA_DELETED',
      targetType: 'MEDIA',
      targetId: id,
      targetName: media.filename,
    });

    return res.status(200).json({ message: 'Media asset deleted successfully.' });
  } catch (err) {
    console.error('Delete Media Error:', err);
    return res.status(500).json({ error: 'Failed to delete media asset.', code: 'SERVER_ERROR' });
  }
}
