import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { v2 as cloudinary } from 'cloudinary';

import {
  UPLOAD_SCOPES,
  cleanEnvValue,
  resolveCloudinaryCredentials,
  sanitizeFilenameBase,
  buildUploadPublicId,
  createSignedUploadPayload,
  serializeMultipartParams,
  validateCompletedUploadAsset,
  logSafeCloudinaryEvent,
} from '../src/services/cloudinary.service.js';
import { getUploadSignature } from '../src/controllers/media.controller.js';
import { getPortfolioUploadSignature } from '../src/controllers/siteMedia.controller.js';
import mediaRoutes from '../src/routes/media.routes.js';
import { adminSiteMediaRoutes } from '../src/routes/siteMedia.routes.js';
import { authenticateAdmin } from '../src/middleware/auth.js';
import { requirePermission } from '../src/middleware/rbac.js';
import {
  buildCloudinaryMultipartEntries,
  buildCloudinaryMultipartFormData,
  uploadMediaWithSignature,
  uploadPortfolioWithSignature,
} from '../../cms-admin-portal/src/utils/cloudinaryUpload.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  PASS: ${name}`);
    passed += 1;
  } catch (err) {
    failed += 1;
    console.error(`  FAIL: ${name}`);
    console.error(`    ${err.stack || err.message}`);
  }
}

function createMockRes() {
  return {
    statusCode: 200,
    data: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.data = payload;
      return this;
    },
  };
}

/**
 * Simulates Cloudinary's server-side signature verification against received HTTP multipart FormData.
 * Mirrors Cloudinary Upload API specification: sorts all received fields (excluding file, api_key,
 * signature, cloud_name, resource_type) alphabetically, joins with '&', appends api_secret, and hashes.
 */
function verifyCloudinaryServerSignature(formDataOrEntries, apiSecret) {
  const entries = Array.isArray(formDataOrEntries)
    ? formDataOrEntries
    : Array.from(formDataOrEntries.entries());

  const ignoredFields = new Set(['file', 'api_key', 'signature', 'cloud_name', 'resource_type']);
  const pairs = [];
  let submittedSignature = null;
  let submittedApiKey = null;

  for (const [key, val] of entries) {
    if (key === 'signature') {
      submittedSignature = String(val);
      continue;
    }
    if (key === 'api_key') {
      submittedApiKey = String(val);
      continue;
    }
    if (ignoredFields.has(key) || val === null || val === undefined || val === '') continue;
    pairs.push([key, String(val)]);
  }

  pairs.sort((a, b) => a[0].localeCompare(b[0]));
  const stringToSign = pairs.map(([k, v]) => `${k}=${v}`.replace(/&/g, '%26')).join('&');
  const expectedSignature = crypto.createHash('sha1').update(stringToSign + apiSecret).digest('hex');

  return {
    matches: submittedSignature === expectedSignature,
    submittedSignature,
    expectedSignature,
    submittedApiKey,
    stringToSign,
  };
}

const TEST_ENV = {
  CLOUDINARY_CLOUD_NAME: 'testcloud_env',
  CLOUDINARY_API_KEY: '123456789012345',
  CLOUDINARY_API_SECRET: 'super_secret_test_key_27chr',
  CLOUDINARY_URL: 'cloudinary://123456789012345:super_secret_test_key_27chr@testcloud_env',
};

async function runSuite() {
  console.log('\n============================================================');
  console.log('Cloudinary Signed Media Upload Regression Suite');
  console.log('============================================================\n');

  // 1. Env & Credential Validation
  await runTest('cleanEnvValue trims whitespace, newlines, and wrapping quotes', () => {
    assert.deepEqual(cleanEnvValue('  "abc123"\r\n '), { value: 'abc123', modified: true });
    assert.deepEqual(cleanEnvValue("'secret_val'\n"), { value: 'secret_val', modified: true });
    assert.deepEqual(cleanEnvValue('clean'), { value: 'clean', modified: false });
  });

  await runTest('resolveCloudinaryCredentials detects mismatch between explicit env vars and CLOUDINARY_URL', () => {
    const mismatchRes = resolveCloudinaryCredentials(
      {
        CLOUDINARY_CLOUD_NAME: 'cloud_a',
        CLOUDINARY_API_KEY: '111111',
        CLOUDINARY_API_SECRET: 'secret_a',
        CLOUDINARY_URL: 'cloudinary://111111:secret_b@cloud_a',
      },
      { configureSdk: false }
    );
    assert.equal(mismatchRes.ready, false);
    assert.equal(mismatchRes.code, 'CLOUDINARY_ENV_MISMATCH');
    assert.ok(mismatchRes.diagnostics.mismatches.includes('api_secret'));
    const serialized = JSON.stringify(mismatchRes);
    assert.equal(serialized.includes('secret_a'), false);
    assert.equal(serialized.includes('secret_b'), false);
  });

  await runTest('resolveCloudinaryCredentials rejects placeholder values and missing credentials', () => {
    const res = resolveCloudinaryCredentials(
      {
        CLOUDINARY_CLOUD_NAME: 'your_cloud_name',
        CLOUDINARY_API_KEY: 'your_api_key',
        CLOUDINARY_API_SECRET: 'your_api_secret',
        CLOUDINARY_URL: 'your_cloudinary_url_here',
      },
      { configureSdk: false }
    );
    assert.equal(res.ready, false);
    assert.equal(res.code, 'CLOUDINARY_NOT_CONFIGURED');
  });

  await runTest('Local backend .env Cloudinary credentials (if present) belong to the same consistent environment', () => {
    if (process.env.CLOUDINARY_CLOUD_NAME || process.env.CLOUDINARY_URL) {
      const creds = resolveCloudinaryCredentials(process.env, { configureSdk: false });
      assert.equal(creds.ready, true, creds.error || 'Expected consistent local Cloudinary env');
      assert.ok(creds.diagnostics.cloudName);
      assert.ok(creds.diagnostics.secretFingerprint);
    }
  });

  // 2. Public ID Sanitization & Prefix Isolation
  await runTest('Sanitizes long filenames without leaving trailing underscores after truncation', () => {
    const longName = 'author-telegram_ai_automation_workflow_diagram.webp';
    const clean = sanitizeFilenameBase(longName, { maxLength: 24, stripRolePrefixes: true });
    assert.equal(clean.endsWith('_'), false, `Trailing underscore found in "${clean}"`);
    assert.equal(clean.endsWith('-'), false, `Trailing hyphen found in "${clean}"`);
    assert.equal(clean.startsWith('author-'), false);

    // Explicitly verify the historical failure stem (30-char slice ending in '_')
    const histCover = buildUploadPublicId('article_cover', 'author-telegram_ai_automation_extra.webp', 1797129459192);
    assert.equal(histCover.publicId.endsWith('_'), false);
    assert.ok(histCover.publicId.startsWith('1797129459192-cover-'));
    assert.equal(histCover.publicId.includes('author-'), false, 'Article cover must never keep author- prefix');
  });

  await runTest('Enforces strict role prefixes across all CMS and portfolio upload types', () => {
    const ts = 1797129459192;
    const cover = buildUploadPublicId('article_cover', 'author-hero_banner.webp', ts);
    const author = buildUploadPublicId('author_avatar', 'profile pic (final).png', ts);
    const library = buildUploadPublicId('media_library', 'feature_card.webp', ts);
    const slide = buildUploadPublicId('landing_slide', 'hero slide.webp', ts);
    const resume = buildUploadPublicId('portfolio_resume', 'Himanshu_Resume_2026_.pdf', ts);
    const video = buildUploadPublicId('portfolio_video', 'demo_intro_cut_.mp4', ts);

    assert.ok(cover.publicId.startsWith(`${ts}-cover-`));
    assert.ok(author.publicId.startsWith(`${ts}-author-`));
    assert.ok(library.publicId.startsWith(`${ts}-media-`));
    assert.ok(slide.publicId.startsWith(`${ts}-slide-`));
    assert.ok(resume.publicId.startsWith(`${ts}-resume-`));
    assert.ok(video.publicId.startsWith(`${ts}-video-`));
    for (const item of [cover, author, library, slide, resume, video]) {
      assert.equal(item.publicId.endsWith('_'), false);
    }
  });

  // 3. Signature Generation & overwrite Serialization Parity
  await runTest('Official SDK normalizes overwrite=true to "1" cleanly and matches multipart FormData 1:1', () => {
    const payload = createSignedUploadPayload(
      {
        uploadType: 'article_cover',
        originalName: 'telegram_ai_automation_banner.webp',
        mimeType: 'image/webp',
        fileSize: 20480,
        fixedTimestamp: 1797129459,
        timestampMs: 1797129459192,
      },
      TEST_ENV
    );

    assert.equal(payload.params.overwrite, '1', 'Must serialize overwrite=true to "1", never "true"');
    assert.equal(payload.sdkParams.overwrite, 1);
    assert.equal(payload.timestamp, 1797129459);
    assert.equal(payload.params.timestamp, '1797129459');
    assert.equal(payload.params.folder, 'gyanvaniai/cms');
    assert.equal(payload.params.public_id, '1797129459192-cover-telegram_ai_automation_banner');

    // Compare directly against official SDK api_sign_request
    const directSdkSig = cloudinary.utils.api_sign_request(payload.sdkParams, TEST_ENV.CLOUDINARY_API_SECRET);
    assert.equal(payload.signature, directSdkSig);

    // Verify naive overwrite=true signature differs from overwrite=1
    const mismatchedSig = cloudinary.utils.api_sign_request(
      { ...payload.sdkParams, overwrite: true },
      TEST_ENV.CLOUDINARY_API_SECRET
    );
    assert.notEqual(mismatchedSig, payload.signature);

    // Build actual frontend FormData and run simulated Cloudinary verification
    const blob = new Blob([Buffer.from('fake-webp-bytes')], { type: 'image/webp' });
    const formData = buildCloudinaryMultipartFormData(payload, blob);
    const check = verifyCloudinaryServerSignature(formData, TEST_ENV.CLOUDINARY_API_SECRET);
    assert.equal(check.matches, true, `Signature mismatch! Expected ${check.expectedSignature}, got ${check.submittedSignature} for string "${check.stringToSign}"`);
    assert.equal(
      check.stringToSign,
      'folder=gyanvaniai/cms&overwrite=1&public_id=1797129459192-cover-telegram_ai_automation_banner&timestamp=1797129459'
    );
  });

  await runTest('serializeMultipartParams handles overwrite=false -> "0" without dropping falsy numeric value', () => {
    const sdkParams = cloudinary.utils.clear_blank(
      cloudinary.utils.build_upload_params({
        folder: 'gyanvaniai/cms',
        public_id: 'asset_1',
        overwrite: false,
        timestamp: 1797129459,
      })
    );
    const serialized = serializeMultipartParams(sdkParams);
    assert.equal(serialized.overwrite, '0');
  });

  await runTest('API secret never appears in signed payload or safe debug logs', () => {
    const logged = [];
    const origInfo = console.info;
    console.info = (...args) => logged.push(args.join(' '));
    try {
      const payload = createSignedUploadPayload(
        {
          uploadType: 'author_avatar',
          originalName: 'profile.png',
          mimeType: 'image/png',
          fileSize: 1024,
          fixedTimestamp: 1797129459,
        },
        TEST_ENV
      );
      logSafeCloudinaryEvent('info', 'TEST_LOG', {
        apiSecret: TEST_ENV.CLOUDINARY_API_SECRET,
        CLOUDINARY_URL: TEST_ENV.CLOUDINARY_URL,
        cloudName: payload.cloudName,
      });

      const payloadJson = JSON.stringify(payload);
      assert.equal(payloadJson.includes(TEST_ENV.CLOUDINARY_API_SECRET), false);
      assert.equal(payloadJson.includes('cloudinary://'), false);
      for (const entry of logged) {
        assert.equal(entry.includes(TEST_ENV.CLOUDINARY_API_SECRET), false);
        assert.equal(entry.includes('cloudinary://'), false);
      }
    } finally {
      console.info = origInfo;
    }
  });

  // 4. Auth, RBAC, and Server-Controlled Parameter Security
  await runTest('Media and portfolio routes enforce authentication and media.upload permission', () => {
    const findRoute = (router, routePath, method) =>
      router.stack.find(
        (layer) =>
          layer.route &&
          layer.route.path === routePath &&
          layer.route.methods[method]
      );

    assert.ok(mediaRoutes.stack.some((l) => l.handle === authenticateAdmin), 'mediaRoutes must use authenticateAdmin');
    assert.ok(adminSiteMediaRoutes.stack.some((l) => l.handle === authenticateAdmin), 'adminSiteMediaRoutes must use authenticateAdmin');

    for (const p of ['/signature', '/complete', '/upload']) {
      const route = findRoute(mediaRoutes, p, 'post');
      assert.ok(route, `Expected POST ${p} in mediaRoutes`);
      assert.ok(route.route.stack.length >= 2, `POST ${p} must include RBAC middleware`);
    }

    for (const p of ['/signature', '/complete-upload', '/upload-resume', '/upload-video']) {
      const route = findRoute(adminSiteMediaRoutes, p, 'post');
      assert.ok(route, `Expected POST ${p} in adminSiteMediaRoutes`);
      assert.ok(route.route.stack.length >= 2, `POST ${p} must include RBAC middleware`);
    }

    // Verify RBAC middleware blocks unauthenticated & unauthorized users cleanly
    const guard = requirePermission('media.upload');
    const res401 = createMockRes();
    let calledNext = false;
    guard({}, res401, () => {
      calledNext = true;
    });
    assert.equal(calledNext, false);
    assert.equal(res401.statusCode, 401);

    const res403 = createMockRes();
    guard({ user: { id: '1', isSuperAdmin: false, permissions: ['media.read'] } }, res403, () => {
      calledNext = true;
    });
    assert.equal(calledNext, false);
    assert.equal(res403.statusCode, 403);
  });

  await runTest('Controller signature endpoints enforce server-controlled folder/overwrite/timestamp and ignore client overrides', async () => {
    const prevEnv = { ...process.env };
    Object.assign(process.env, TEST_ENV);
    try {
      const req = {
        user: { id: 'admin1', isSuperAdmin: true },
        body: {
          uploadType: 'article_cover',
          originalName: 'author-hack_cover.webp',
          mimeType: 'image/webp',
          fileSize: 5000,
          // Attempted client tampering
          folder: 'arbitrary/public/folder',
          overwrite: false,
          timestamp: 1000,
          public_id: '../hacked',
          api_secret: 'attacker_secret',
          upload_preset: 'unsigned_preset',
        },
      };
      const res = createMockRes();
      await getUploadSignature(req, res);

      assert.equal(res.statusCode, 200);
      assert.equal(res.data.params.folder, 'gyanvaniai/cms');
      assert.equal(res.data.params.overwrite, '1');
      assert.notEqual(res.data.timestamp, 1000);
      assert.equal(res.data.params.timestamp, String(res.data.timestamp));
      assert.equal(res.data.params.public_id.includes('-cover-'), true);
      assert.equal(res.data.params.public_id.includes('author-'), false);
      assert.equal(res.data.params.upload_preset, undefined);
      assert.equal('apiSecret' in res.data, false);
      assert.equal('api_secret' in res.data, false);

      // Reject portfolio scope on CMS signature endpoint
      const badScopeRes = createMockRes();
      await getUploadSignature(
        { body: { uploadType: 'portfolio_video', originalName: 'vid.mp4', mimeType: 'video/mp4' } },
        badScopeRes
      );
      assert.equal(badScopeRes.statusCode, 400);
      assert.equal(badScopeRes.data.code, 'INVALID_UPLOAD_TYPE');
    } finally {
      process.env = prevEnv;
    }
  });

  // 5. Full End-to-End Frontend -> Backend Signature -> Cloudinary Multipart Flow Tests (All 4 Asset Types)
  for (const scenario of [
    {
      label: 'Author Profile Photo Upload (author_avatar)',
      kind: 'cms',
      uploadType: 'author_avatar',
      originalName: 'founder portrait.png',
      mimeType: 'image/png',
      expectedFolder: 'gyanvaniai/cms',
      expectedPrefix: '-author-',
      expectedResourceType: 'image',
    },
    {
      label: 'Article Cover Image Upload (article_cover, strips accidental author- prefix)',
      kind: 'cms',
      uploadType: 'article_cover',
      originalName: 'author-telegram_ai_automation_hero_card.webp',
      mimeType: 'image/webp',
      expectedFolder: 'gyanvaniai/cms',
      expectedPrefix: '-cover-',
      expectedResourceType: 'image',
    },
    {
      label: 'Media Library Upload (media_library)',
      kind: 'cms',
      uploadType: 'media_library',
      originalName: 'workflow_architecture_v2_.png',
      mimeType: 'image/png',
      expectedFolder: 'gyanvaniai/cms',
      expectedPrefix: '-media-',
      expectedResourceType: 'auto',
    },
    {
      label: 'Portfolio Resume PDF Upload (portfolio_resume)',
      kind: 'portfolio',
      uploadType: 'portfolio_resume',
      originalName: 'Himanshu_Bharti_Resume_.pdf',
      mimeType: 'application/pdf',
      expectedFolder: 'portfolio_media/resumes',
      expectedPrefix: '-resume-',
      expectedResourceType: 'auto',
    },
    {
      label: 'Portfolio Intro Video Upload (portfolio_video)',
      kind: 'portfolio',
      uploadType: 'portfolio_video',
      originalName: 'intro_walkthrough_.mp4',
      mimeType: 'video/mp4',
      expectedFolder: 'portfolio_media/videos',
      expectedPrefix: '-video-',
      expectedResourceType: 'video',
    },
  ]) {
    await runTest(`E2E signed multipart upload simulation: ${scenario.label}`, async () => {
      const prevEnv = { ...process.env };
      Object.assign(process.env, TEST_ENV);
      try {
        let completedBody = null;
        let capturedCloudinaryUrl = null;
        let capturedVerification = null;

        const mockApiClient = {
          async getMediaUploadSignature(reqBody) {
            const res = createMockRes();
            await getUploadSignature({ body: reqBody }, res);
            if (res.statusCode >= 400) {
              const err = new Error(res.data.error);
              err.code = res.data.code;
              throw err;
            }
            return res.data;
          },
          async completeMediaUpload(body) {
            completedBody = body;
            return {
              media: {
                id: '65f000000000000000000001',
                url: body.secureUrl,
                uploadType: body.uploadType,
                cloudinaryPublicId: body.publicId,
              },
            };
          },
          async getPortfolioUploadSignature(reqBody) {
            const res = createMockRes();
            await getPortfolioUploadSignature({ body: reqBody }, res);
            if (res.statusCode >= 400) {
              const err = new Error(res.data.error);
              err.code = res.data.code;
              throw err;
            }
            return res.data;
          },
          async completePortfolioUpload(body) {
            completedBody = body;
            return scenario.uploadType === 'portfolio_resume'
              ? { resume: { url: body.secureUrl, fileName: body.fileName, updatedAt: new Date().toISOString() } }
              : { video: { url: body.secureUrl, posterUrl: body.posterUrl, updatedAt: new Date().toISOString() } };
          },
        };

        const mockFetch = async (url, init) => {
          capturedCloudinaryUrl = url;
          const entries = Array.from(init.body.entries());
          capturedVerification = verifyCloudinaryServerSignature(entries, TEST_ENV.CLOUDINARY_API_SECRET);
          if (!capturedVerification.matches) {
            return {
              ok: false,
              status: 400,
              headers: { get: () => 'application/json' },
              json: async () => ({
                error: {
                  message: `Invalid Signature ${capturedVerification.submittedSignature}. String to sign - '${capturedVerification.stringToSign}'.`,
                },
              }),
            };
          }

          const fieldMap = Object.fromEntries(entries.filter(([k]) => k !== 'file'));
          const fullPublicId = `${fieldMap.folder}/${fieldMap.public_id}`;
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({
              secure_url: `https://res.cloudinary.com/${TEST_ENV.CLOUDINARY_CLOUD_NAME}/${scenario.expectedResourceType}/upload/v1797129459/${fullPublicId}`,
              public_id: fullPublicId,
              asset_folder: fieldMap.folder,
              bytes: 1234,
              format: scenario.originalName.split('.').pop(),
            }),
          };
        };

        const blob = new Blob([Buffer.from('mock-binary-content')], { type: scenario.mimeType });

        if (scenario.kind === 'cms') {
          const out = await uploadMediaWithSignature(
            {
              file: blob,
              originalName: scenario.originalName,
              mimeType: scenario.mimeType,
              altText: scenario.label,
              uploadType: scenario.uploadType,
            },
            mockApiClient,
            mockFetch
          );
          assert.ok(out.media.url.startsWith(`https://res.cloudinary.com/${TEST_ENV.CLOUDINARY_CLOUD_NAME}/`));
          assert.equal(out.media.uploadType, scenario.uploadType);
        } else {
          const out = await uploadPortfolioWithSignature(
            scenario.uploadType,
            {
              file: blob,
              fileName: scenario.originalName,
              mimeType: scenario.mimeType,
              title: 'Intro Video',
              posterUrl: '/portfolio_crm.webp',
            },
            mockApiClient,
            mockFetch
          );
          const asset = scenario.uploadType === 'portfolio_resume' ? out.resume : out.video;
          assert.ok(asset.url.startsWith(`https://res.cloudinary.com/${TEST_ENV.CLOUDINARY_CLOUD_NAME}/`));
        }

        assert.equal(
          capturedCloudinaryUrl,
          `https://api.cloudinary.com/v1_1/${TEST_ENV.CLOUDINARY_CLOUD_NAME}/${scenario.expectedResourceType}/upload`
        );
        assert.equal(capturedVerification.matches, true, `Cloudinary rejected signature: ${capturedVerification.stringToSign}`);
        assert.ok(capturedVerification.stringToSign.includes(`folder=${scenario.expectedFolder}`));
        assert.ok(capturedVerification.stringToSign.includes('overwrite=1'));
        assert.ok(capturedVerification.stringToSign.includes(scenario.expectedPrefix));
        assert.equal(completedBody.publicId.includes('_&'), false);
      } finally {
        process.env = prevEnv;
      }
    });
  }

  // 6. Completed Asset URL / Folder / Prefix Validation
  await runTest('validateCompletedUploadAsset rejects untrusted URLs, mismatched clouds, and cross-scope prefixes', () => {
    const coverScope = UPLOAD_SCOPES.article_cover;

    const okFixed = validateCompletedUploadAsset(
      {
        secureUrl: 'https://res.cloudinary.com/testcloud_env/image/upload/v1797129459/gyanvaniai/cms/1797129459192-cover-banner.webp',
        publicId: 'gyanvaniai/cms/1797129459192-cover-banner',
        scope: coverScope,
      },
      TEST_ENV
    );
    assert.equal(okFixed.ok, true);

    const okDynamic = validateCompletedUploadAsset(
      {
        secureUrl: 'https://res.cloudinary.com/testcloud_env/image/upload/v1797129459/1797129459192-cover-banner.webp',
        publicId: '1797129459192-cover-banner',
        assetFolder: 'gyanvaniai/cms',
        scope: coverScope,
      },
      TEST_ENV
    );
    assert.equal(okDynamic.ok, true);

    const wrongCloud = validateCompletedUploadAsset(
      {
        secureUrl: 'https://res.cloudinary.com/wrong_cloud/image/upload/v1/gyanvaniai/cms/1797129459192-cover-banner.webp',
        publicId: 'gyanvaniai/cms/1797129459192-cover-banner',
        scope: coverScope,
      },
      TEST_ENV
    );
    assert.equal(wrongCloud.ok, false);
    assert.equal(wrongCloud.code, 'UNTRUSTED_ASSET_URL');

    const crossPrefix = validateCompletedUploadAsset(
      {
        secureUrl: 'https://res.cloudinary.com/testcloud_env/image/upload/v1/gyanvaniai/cms/1797129459192-author-bad.webp',
        publicId: 'gyanvaniai/cms/1797129459192-author-bad',
        scope: coverScope,
      },
      TEST_ENV
    );
    assert.equal(crossPrefix.ok, false);
    assert.equal(crossPrefix.code, 'INVALID_PUBLIC_ID');
  });

  console.log('\n------------------------------------------------------------');
  console.log(`Cloudinary Regression Tests Complete: ${passed} passed, ${failed} failed`);
  console.log('------------------------------------------------------------\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runSuite().catch((err) => {
  console.error('Fatal suite error:', err);
  process.exit(1);
});
