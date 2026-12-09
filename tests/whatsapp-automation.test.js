/**
 * WhatsApp 3-Template Fallback & Manual Dispatch Verification Suite
 * Uses an isolated MongoDB test database and an embedded local mock GyanVaniAI WhatsApp API server.
 */

process.env.DISABLE_RATE_LIMIT = 'true';
process.env.DISABLE_CSRF = 'true';
process.env.MONGODB_DB_NAME = 'gyanvaniai_whatsapp_test';
process.env.GYANVANIAI_WHATSAPP_API_KEY = 'test-template-key-1234567890abcdef';
process.env.SMTP_USER = '';
process.env.SMTP_PASS = '';
process.env.REDIS_URL = '';

import http from 'node:http';
import assert from 'node:assert';
import { ObjectId } from 'mongodb';

const { connectDB, closeDB } = await import('../src/db/connection.js');
const { closeRedis } = await import('../src/db/redis.js');
const { startServer } = await import('../src/server.js');
const { stopScheduledPublishWorker } = await import('../src/services/publisher.service.js');
const { createSession } = await import('../src/services/session.service.js');
const { hashPassword } = await import('../src/utils/crypto.js');
const { normalizeWhatsappPhone } = await import('../src/services/whatsapp.service.js');
const {
  processDueWhatsappJobs,
  stopWhatsappFallbackWorker,
  WHATSAPP_JOBS_COLLECTION,
} = await import('../src/services/whatsappDispatch.service.js');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err.stack || err.message}`);
    failed++;
  }
}

function startMockWhatsappApiServer() {
  const behavior = {
    failTemplates: new Set(),
    sendLog: [],
  };

  const mockTemplates = [
    {
      id: '101',
      name: 'welcome_primary_v1',
      language: 'en_US',
      status: 'APPROVED',
      category: 'UTILITY',
      components: [
        { type: 'HEADER', format: 'TEXT', text: 'Welcome to GyanVaniAi' },
        { type: 'BODY', text: 'Hi {{1}}, thank you for contacting {{2}}!', example: { body_text: [['Alex', 'GyanVaniAi']] } },
        { type: 'FOOTER', text: 'Reply STOP to opt out.' },
      ],
    },
    {
      id: '102',
      name: 'fallback_followup_v1',
      language: 'en_US',
      status: 'APPROVED',
      category: 'MARKETING',
      components: [
        { type: 'BODY', text: 'Hello {{1}}, we received your request {{2}}.', example: { body_text: [['Alex', 'REF1']] } },
      ],
    },
    {
      id: '103',
      name: 'hello_world',
      language: 'en_US',
      status: 'APPROVED',
      category: 'UTILITY',
      components: [
        { type: 'BODY', text: 'Welcome and congratulations!!' },
      ],
    },
    {
      id: '104',
      name: 'flow_unsupported_v1',
      language: 'hi',
      status: 'APPROVED',
      category: 'MARKETING',
      components: [
        { type: 'BODY', text: 'Namaste {{1}}' },
        { type: 'BUTTONS', buttons: [{ type: 'FLOW', text: 'Book Demo', flow_id: 123 }] },
      ],
    },
  ];

  const server = http.createServer(async (req, res) => {
    const keyHeader = req.headers['x-template-key'];
    if (!keyHeader) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 401, error: 'Unauthorized', message: 'Missing X-Template-Key' }));
      return;
    }

    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;
    let bodyJson = {};
    try {
      if (rawBody) bodyJson = JSON.parse(rawBody);
    } catch {
      // ignore
    }

    res.setHeader('Content-Type', 'application/json');

    if (req.method === 'GET' && pathname === '/templates') {
      res.writeHead(200);
      res.end(JSON.stringify({ templates: mockTemplates, nextCursor: null }));
      return;
    }

    const detailMatch = pathname.match(/^\/templates\/([^/]+)\/([^/]+)$/);
    if (req.method === 'GET' && detailMatch) {
      const name = decodeURIComponent(detailMatch[1]);
      const language = decodeURIComponent(detailMatch[2]);
      if (name === 'flow_unsupported_v1') {
        res.writeHead(400);
        res.end(JSON.stringify({ status: 400, error: 'Bad Request', message: 'Unsupported button type FLOW', traceId: 'trace-flow-400' }));
        return;
      }
      const tmpl = mockTemplates.find((t) => t.name === name && t.language === language);
      if (!tmpl) {
        res.writeHead(404);
        res.end(JSON.stringify({ status: 404, error: 'Not Found', message: 'Template not found' }));
        return;
      }
      const fields = name === 'hello_world'
        ? []
        : [
            { key: 'body.1', type: 'text', required: true, example: 'Alex' },
            { key: 'body.2', type: 'text', required: true, example: 'Acme' },
          ];
      res.writeHead(200);
      res.end(JSON.stringify({ template: tmpl, fields }));
      return;
    }

    const previewMatch = pathname.match(/^\/templates\/([^/]+)\/([^/]+)\/preview$/);
    if (req.method === 'POST' && previewMatch) {
      const name = decodeURIComponent(previewMatch[1]);
      const vals = bodyJson.values || {};
      res.writeHead(200);
      res.end(JSON.stringify([
        { type: 'BODY', text: `Preview for ${name}: ${vals['body.1'] || 'User'} (${vals['body.2'] || 'N/A'})` },
      ]));
      return;
    }

    const sendMatch = pathname.match(/^\/templates\/([^/]+)\/([^/]+)\/send$/);
    if (req.method === 'POST' && sendMatch) {
      const name = decodeURIComponent(sendMatch[1]);
      const language = decodeURIComponent(sendMatch[2]);
      behavior.sendLog.push({ name, language, to: bodyJson.to, values: bodyJson.values });

      if (behavior.failTemplates.has(name)) {
        res.writeHead(400);
        res.end(JSON.stringify({
          status: 400,
          error: 'Bad Request',
          message: `Simulated failure for ${name}`,
          traceId: `trace-fail-${name}`,
        }));
        return;
      }

      res.writeHead(200);
      res.end(JSON.stringify({
        success: true,
        messageId: `wamid.mock.${Date.now()}`,
        status: 'accepted',
      }));
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Mock endpoint not found' }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        behavior,
      });
    });
  });
}

async function runTests() {
  console.log('\n===============================================================');
  console.log('💬 WHATSAPP 3-TEMPLATE FALLBACK & MANUAL DISPATCH TEST SUITE');
  console.log('===============================================================\n');

  const mockApi = await startMockWhatsappApiServer();
  let appServer = null;
  const TEST_PORT = 5098;
  const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

  try {
    const { db } = await connectDB(null, 'gyanvaniai_whatsapp_test');
    await db.dropDatabase();
    await connectDB(null, 'gyanvaniai_whatsapp_test');

    // Seed minimal super_admin role & user for auth testing
    const roleRes = await db.collection('admin_roles').insertOne({
      key: 'super_admin',
      name: 'Super Admin',
      isSystemRole: true,
      permissionKeys: [],
      createdAt: new Date(),
    });
    const userRes = await db.collection('admin_users').insertOne({
      name: 'Test Super Admin',
      emailNormalized: 'testadmin@gyanvaniai.com',
      passwordHash: await hashPassword('TestPass@2026!'),
      roleIds: [roleRes.insertedId],
      status: 'active',
      createdAt: new Date(),
    });
    const session = await createSession({ userId: userRes.insertedId });
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.rawToken}`,
    };

    appServer = await startServer(TEST_PORT);
    stopWhatsappFallbackWorker(); // We invoke processDueWhatsappJobs deterministically in tests

    await test('Phone normalization handles E.164, 10-digit Indian, leading 0, and rejects invalid', async () => {
      assert.strictEqual(normalizeWhatsappPhone('+91 98765-43210'), '+919876543210');
      assert.strictEqual(normalizeWhatsappPhone('9876543210'), '+919876543210');
      assert.strictEqual(normalizeWhatsappPhone('09876543210'), '+919876543210');
      assert.strictEqual(normalizeWhatsappPhone('+1 (415) 555-2671'), '+14155552671');
      assert.strictEqual(normalizeWhatsappPhone('not-a-phone'), null);
      assert.strictEqual(normalizeWhatsappPhone(''), null);
    });

    await test('Admin saves 3-template fallback configuration pointing to mock API and masks key on GET', async () => {
      const saveRes = await fetch(`${BASE_URL}/api/admin/whatsapp/config`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          enabled: true,
          apiBaseUrl: mockApi.baseUrl,
          defaultCountryCode: '+91',
          retryGapMinutes: 10,
          channelScope: 'all',
          templates: [
            {
              slot: 1,
              enabled: true,
              name: 'welcome_primary_v1',
              language: 'en_US',
              variableMappings: {
                'body.1': { source: 'lead.name', fallbackValue: 'there' },
                'body.2': { source: 'lead.company', fallbackValue: 'GyanVaniAi' },
              },
            },
            {
              slot: 2,
              enabled: true,
              name: 'fallback_followup_v1',
              language: 'en_US',
              variableMappings: {
                'body.1': { source: 'lead.firstName', fallbackValue: 'Friend' },
                'body.2': { source: 'lead.referenceId', fallbackValue: 'REQ' },
              },
            },
            {
              slot: 3,
              enabled: true,
              name: 'hello_world',
              language: 'en_US',
              variableMappings: {},
            },
          ],
        }),
      });
      assert.strictEqual(saveRes.status, 200);
      const saveJson = await saveRes.json();
      assert.strictEqual(saveJson.settings.enabled, true);
      assert.strictEqual(saveJson.settings.retryGapMinutes, 10);
      assert.strictEqual(saveJson.settings.templates.length, 3);
      assert.ok(!JSON.stringify(saveJson).includes('test-template-key-1234567890abcdef'));
    });

    await test('Admin endpoints proxy GET /templates, GET /templates/:name/:lang (incl. 400 FLOW fallback), and POST /preview', async () => {
      const listRes = await fetch(`${BASE_URL}/api/admin/whatsapp/templates`, { headers: authHeaders });
      assert.strictEqual(listRes.status, 200);
      const listJson = await listRes.json();
      assert.strictEqual(listJson.templates.length, 4);

      const flowRes = await fetch(`${BASE_URL}/api/admin/whatsapp/templates/flow_unsupported_v1/hi`, { headers: authHeaders });
      assert.strictEqual(flowRes.status, 200);
      const flowJson = await flowRes.json();
      assert.strictEqual(flowJson.unsupported, true);
      assert.ok(flowJson.warning.includes('FLOW'));
      assert.strictEqual(flowJson.fields[0].key, 'body.1');

      const previewRes = await fetch(`${BASE_URL}/api/admin/whatsapp/templates/welcome_primary_v1/en_US/preview`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          variableMappings: {
            'body.1': { source: 'lead.name' },
            'body.2': { source: 'lead.company' },
          },
          sampleLead: { name: 'Riya Patel', company: 'Beta AI' },
        }),
      });
      assert.strictEqual(previewRes.status, 200);
      const previewJson = await previewRes.json();
      assert.ok(previewJson.components[0].text.includes('Riya Patel'));
    });

    await test('Scenario A: When 1st template succeeds on form submit, 2nd & 3rd templates are NEVER sent', async () => {
      mockApi.behavior.failTemplates.clear();
      mockApi.behavior.sendLog.length = 0;

      const formRes = await fetch(`${BASE_URL}/api/public/contact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Aarav Verma',
          email: `aarav.a.${Date.now()}@example.com`,
          phone: '9876543210',
          company: 'Verma Systems',
          message: 'Looking for CRM automation demo.',
          consent: true,
        }),
      });
      assert.strictEqual(formRes.status, 201);
      const formJson = await formRes.json();

      assert.strictEqual(mockApi.behavior.sendLog.length, 1);
      assert.strictEqual(mockApi.behavior.sendLog[0].name, 'welcome_primary_v1');
      assert.strictEqual(mockApi.behavior.sendLog[0].to, '+919876543210');
      assert.strictEqual(mockApi.behavior.sendLog[0].values['body.1'], 'Aarav Verma');
      assert.strictEqual(mockApi.behavior.sendLog[0].values['body.2'], 'Verma Systems');

      const job = await db.collection(WHATSAPP_JOBS_COLLECTION).findOne({ leadId: new (await import('mongodb')).ObjectId(formJson.leadId) });
      assert.strictEqual(job.status, 'completed');
      assert.strictEqual(job.succeededTemplate.step, 1);
      assert.strictEqual(job.nextAttemptAt, null);

      // Even after running worker, 2nd & 3rd must never run
      await processDueWhatsappJobs();
      assert.strictEqual(mockApi.behavior.sendLog.length, 1);
    });

    await test('Scenario B: 1st template fails -> waits 10 min -> 2nd template succeeds -> 3rd NEVER sent', async () => {
      mockApi.behavior.failTemplates.clear();
      mockApi.behavior.failTemplates.add('welcome_primary_v1');
      mockApi.behavior.sendLog.length = 0;

      const formRes = await fetch(`${BASE_URL}/api/public/contact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Priya Nair',
          email: `priya.b.${Date.now()}@example.com`,
          phone: '+91 91234 56789',
          message: 'Need AI chatbot integration.',
          consent: true,
        }),
      });
      assert.strictEqual(formRes.status, 201);
      const formJson = await formRes.json();
      const { ObjectId } = await import('mongodb');
      const leadObjId = new ObjectId(formJson.leadId);

      assert.strictEqual(mockApi.behavior.sendLog.length, 1);
      assert.strictEqual(mockApi.behavior.sendLog[0].name, 'welcome_primary_v1');

      let job = await db.collection(WHATSAPP_JOBS_COLLECTION).findOne({ leadId: leadObjId });
      assert.strictEqual(job.status, 'scheduled');
      assert.strictEqual(job.currentStepIndex, 1);
      const diffMs = new Date(job.nextAttemptAt).getTime() - Date.now();
      assert.ok(diffMs > 9 * 60 * 1000 && diffMs <= 10 * 60 * 1000 + 5000, `Expected ~10m delay, got ${diffMs}ms`);

      // Running worker before 10 min should NOT send Step 2
      const earlySummary = await processDueWhatsappJobs();
      assert.strictEqual(earlySummary.processed, 0);
      assert.strictEqual(mockApi.behavior.sendLog.length, 1);

      // Simulate 10 minutes elapsed
      await db.collection(WHATSAPP_JOBS_COLLECTION).updateOne(
        { _id: job._id },
        { $set: { nextAttemptAt: new Date(Date.now() - 1000) } }
      );

      const step2Summary = await processDueWhatsappJobs();
      assert.strictEqual(step2Summary.processed, 1);
      assert.strictEqual(step2Summary.completed, 1);
      assert.strictEqual(mockApi.behavior.sendLog.length, 2);
      assert.strictEqual(mockApi.behavior.sendLog[1].name, 'fallback_followup_v1');
      assert.strictEqual(mockApi.behavior.sendLog[1].values['body.1'], 'Priya');

      job = await db.collection(WHATSAPP_JOBS_COLLECTION).findOne({ _id: job._id });
      assert.strictEqual(job.status, 'completed');
      assert.strictEqual(job.succeededTemplate.step, 2);
      assert.strictEqual(job.nextAttemptAt, null);

      // 3rd template must NEVER fire
      await processDueWhatsappJobs();
      assert.strictEqual(mockApi.behavior.sendLog.length, 2);
    });

    await test('Scenario C: All 3 templates fail (10m gaps) -> stops permanently after 3rd failure', async () => {
      mockApi.behavior.failTemplates.clear();
      mockApi.behavior.failTemplates.add('welcome_primary_v1');
      mockApi.behavior.failTemplates.add('fallback_followup_v1');
      mockApi.behavior.failTemplates.add('hello_world');
      mockApi.behavior.sendLog.length = 0;

      const formRes = await fetch(`${BASE_URL}/api/public/contact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Karan Mehta',
          email: `karan.c.${Date.now()}@example.com`,
          phone: '+919000011111',
          message: 'Interested in enterprise voice AI.',
          consent: true,
        }),
      });
      assert.strictEqual(formRes.status, 201);
      const { leadId } = await formRes.json();
      const { ObjectId } = await import('mongodb');
      const leadObjId = new ObjectId(leadId);

      // Step 1 attempted immediately
      assert.strictEqual(mockApi.behavior.sendLog.length, 1);
      let job = await db.collection(WHATSAPP_JOBS_COLLECTION).findOne({ leadId: leadObjId });
      assert.strictEqual(job.status, 'scheduled');
      assert.strictEqual(job.currentStepIndex, 1);

      // Simulate +10m -> Step 2 runs and fails -> schedules Step 3 in +10m
      await db.collection(WHATSAPP_JOBS_COLLECTION).updateOne(
        { _id: job._id },
        { $set: { nextAttemptAt: new Date(Date.now() - 1000) } }
      );
      await processDueWhatsappJobs();
      assert.strictEqual(mockApi.behavior.sendLog.length, 2);
      assert.strictEqual(mockApi.behavior.sendLog[1].name, 'fallback_followup_v1');

      job = await db.collection(WHATSAPP_JOBS_COLLECTION).findOne({ _id: job._id });
      assert.strictEqual(job.status, 'scheduled');
      assert.strictEqual(job.currentStepIndex, 2);

      // Simulate another +10m -> Step 3 runs and fails -> permanently 'failed', NEVER retries again
      await db.collection(WHATSAPP_JOBS_COLLECTION).updateOne(
        { _id: job._id },
        { $set: { nextAttemptAt: new Date(Date.now() - 1000) } }
      );
      const finalSummary = await processDueWhatsappJobs();
      assert.strictEqual(finalSummary.failed, 1);
      assert.strictEqual(mockApi.behavior.sendLog.length, 3);
      assert.strictEqual(mockApi.behavior.sendLog[2].name, 'hello_world');

      job = await db.collection(WHATSAPP_JOBS_COLLECTION).findOne({ _id: job._id });
      assert.strictEqual(job.status, 'failed');
      assert.strictEqual(job.attempts.length, 3);
      assert.strictEqual(job.nextAttemptAt, null);
      assert.ok(job.exhaustedAt);

      // Confirm no more retries ever happen
      const postSummary = await processDueWhatsappJobs();
      assert.strictEqual(postSummary.processed, 0);
      assert.strictEqual(mockApi.behavior.sendLog.length, 3);
    });

    await test('Scenario D: Admin manual send to selected leads sends to phone-verified leads & skips no-phone leads', async () => {
      mockApi.behavior.failTemplates.clear();
      mockApi.behavior.sendLog.length = 0;

      const now = new Date();
      const lead1Res = await db.collection('contact_leads').insertOne({
        name: 'Sneha Kapoor',
        email: 'sneha@example.com',
        emailNormalized: 'sneha@example.com',
        phone: '+91 98111 22333',
        company: 'Kapoor Labs',
        message: 'Manual lead 1',
        status: 'new',
        channel: 'crm',
        createdAt: now,
        updatedAt: now,
      });
      const lead2Res = await db.collection('contact_leads').insertOne({
        name: 'No Phone User',
        email: 'nophone@example.com',
        emailNormalized: 'nophone@example.com',
        phone: null,
        message: 'Manual lead 2',
        status: 'new',
        channel: 'portfolio',
        createdAt: now,
        updatedAt: now,
      });

      const manualRes = await fetch(`${BASE_URL}/api/admin/whatsapp/send-manual`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          leadIds: [lead1Res.insertedId.toString(), lead2Res.insertedId.toString()],
          mode: 'single',
          templateName: 'welcome_primary_v1',
          language: 'en_US',
          variableMappings: {
            'body.1': { source: 'lead.name' },
            'body.2': { source: 'lead.company' },
          },
          newStatus: 'contacted',
        }),
      });
      assert.strictEqual(manualRes.status, 200);
      const manualJson = await manualRes.json();
      assert.strictEqual(manualJson.sentCount, 1);
      assert.strictEqual(manualJson.skippedCount, 1);
      assert.strictEqual(manualJson.failedCount, 0);
      assert.strictEqual(mockApi.behavior.sendLog.length, 1);
      assert.strictEqual(mockApi.behavior.sendLog[0].to, '+919811122333');
      assert.strictEqual(mockApi.behavior.sendLog[0].values['body.1'], 'Sneha Kapoor');

      const updatedLead1 = await db.collection('contact_leads').findOne({ _id: lead1Res.insertedId });
      assert.strictEqual(updatedLead1.status, 'contacted');
      assert.strictEqual(updatedLead1.whatsappStatus, 'sent');
      assert.ok(Array.isArray(updatedLead1.whatsappLogs) && updatedLead1.whatsappLogs.length === 1);
    });

    await test('Scenario E: 24h same-template cooldown rotates across 3 templates on repeat forms, blocks 4th in 24h, resets after 24h, while saving CRM leads', async () => {
      mockApi.behavior.failTemplates.clear();
      mockApi.behavior.sendLog.length = 0;

      // 1st submission -> sends Template #1 (welcome_primary_v1)
      const res1 = await fetch(`${BASE_URL}/api/public/contact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Vikram Singh',
          email: `vikram.1.${Date.now()}@example.com`,
          phone: '9822001122',
          message: 'First inquiry for AI agents.',
          consent: true,
        }),
      });
      assert.strictEqual(res1.status, 201);
      assert.strictEqual(mockApi.behavior.sendLog.length, 1);
      assert.strictEqual(mockApi.behavior.sendLog[0].name, 'welcome_primary_v1');

      // 2nd submission in 24h with DIFFERENT phone formatting -> sends Template #2 (fallback_followup_v1)
      const res2 = await fetch(`${BASE_URL}/api/public/contact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Vikram Singh',
          email: `vikram.2.${Date.now()}@example.com`,
          phone: '09822001122',
          message: 'Second inquiry 5 minutes later.',
          consent: true,
        }),
      });
      assert.strictEqual(res2.status, 201);
      assert.strictEqual(mockApi.behavior.sendLog.length, 2, '2nd submission in 24h should send unused Template #2');
      assert.strictEqual(mockApi.behavior.sendLog[1].name, 'fallback_followup_v1');

      // 3rd submission in 24h -> sends Template #3 (hello_world)
      const res3 = await fetch(`${BASE_URL}/api/public/contact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Vikram Singh',
          email: `vikram.3.${Date.now()}@example.com`,
          phone: '+91 98220-01122',
          message: 'Third inquiry within 24h.',
          consent: true,
        }),
      });
      assert.strictEqual(res3.status, 201);
      assert.strictEqual(mockApi.behavior.sendLog.length, 3, '3rd submission in 24h should send unused Template #3');
      assert.strictEqual(mockApi.behavior.sendLog[2].name, 'hello_world');

      // 4th submission within 24h -> all 3 defined templates sent -> blocked by 24h cooldown (CRM lead still saved)
      const res4 = await fetch(`${BASE_URL}/api/public/contact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Vikram Singh',
          email: `vikram.4.${Date.now()}@example.com`,
          phone: '+919822001122',
          message: 'Fourth inquiry within 24h should skip WhatsApp.',
          consent: true,
        }),
      });
      assert.strictEqual(res4.status, 201);
      const data4 = await res4.json();
      assert.ok(data4.leadId, 'CRM lead #4 should still be created');
      assert.strictEqual(mockApi.behavior.sendLog.length, 3, '4th form submission in 24h must NOT send WhatsApp again');

      const lead4 = await db.collection('contact_leads').findOne({ _id: new ObjectId(data4.leadId) });
      assert.strictEqual(lead4.whatsappStatus, 'skipped_cooldown');

      const skipJob = await db.collection(WHATSAPP_JOBS_COLLECTION).findOne({ leadId: new ObjectId(data4.leadId) });
      assert.strictEqual(skipJob.status, 'skipped_cooldown');

      // Simulate >24 hours elapsed on original completed jobs -> 5th submission SHOULD send Template #1 again
      const past25h = new Date(Date.now() - 25 * 60 * 60 * 1000);
      await db.collection(WHATSAPP_JOBS_COLLECTION).updateMany(
        { toPhone: '+919822001122', status: 'completed' },
        {
          $set: {
            'succeededTemplate.attemptedAt': past25h,
            updatedAt: past25h,
            createdAt: past25h,
          },
        }
      );

      const res5 = await fetch(`${BASE_URL}/api/public/contact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Vikram Singh',
          email: `vikram.5.${Date.now()}@example.com`,
          phone: '+919822001122',
          message: 'Inquiry after 25 hours.',
          consent: true,
        }),
      });
      assert.strictEqual(res5.status, 201);
      assert.strictEqual(mockApi.behavior.sendLog.length, 4, 'WhatsApp /send should fire again after 24h expires');
      assert.strictEqual(mockApi.behavior.sendLog[3].name, 'welcome_primary_v1');
    });

    await test('Scenario F: Concurrent double-submit with same phone triggers only 1 WhatsApp send', async () => {
      mockApi.behavior.failTemplates.clear();
      mockApi.behavior.sendLog.length = 0;

      const ts = Date.now();
      const [r1, r2] = await Promise.all([
        fetch(`${BASE_URL}/api/public/contact`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Race Test User A',
            email: `race.a.${ts}@example.com`,
            phone: '+919777766666',
            message: 'Concurrent submission A.',
            consent: true,
          }),
        }),
        fetch(`${BASE_URL}/api/public/contact`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Race Test User B',
            email: `race.b.${ts}@example.com`,
            phone: '9777766666',
            message: 'Concurrent submission B.',
            consent: true,
          }),
        }),
      ]);

      assert.strictEqual(r1.status, 201);
      assert.strictEqual(r2.status, 201);
      assert.strictEqual(mockApi.behavior.sendLog.length, 1, 'Exactly one WhatsApp message should send under concurrent submit');
    });

    await test('Scenario G: Manual send blocks same template for 24h, allows different templates, & supports manual override', async () => {
      mockApi.behavior.failTemplates.clear();
      mockApi.behavior.sendLog.length = 0;

      const freshLeadRes = await db.collection('contact_leads').insertOne({
        name: 'Cooldown Manual Lead',
        email: `cdmanual.${Date.now()}@example.com`,
        emailNormalized: `cdmanual.${Date.now()}@example.com`,
        phone: '+919666655555',
        company: 'Manual Co',
        message: 'Testing manual cooldown',
        status: 'new',
        channel: 'crm',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const leadIdStr = freshLeadRes.insertedId.toString();

      // 1. First manual send (hello_world) succeeds
      const send1 = await fetch(`${BASE_URL}/api/admin/whatsapp/send-manual`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          leadIds: [leadIdStr],
          mode: 'single',
          templateName: 'hello_world',
          language: 'en_US',
          enforceCooldown: true,
        }),
      });
      assert.strictEqual(send1.status, 200);
      const s1Json = await send1.json();
      assert.strictEqual(s1Json.sentCount, 1);

      // 2. Cooldown check reports sameTemplateBlocked: true for hello_world, false for fallback_followup_v1
      const cdSameRes = await fetch(`${BASE_URL}/api/admin/whatsapp/check-cooldown`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ leadIds: [leadIdStr], templateName: 'hello_world', language: 'en_US' }),
      });
      assert.strictEqual(cdSameRes.status, 200);
      const cdSameJson = await cdSameRes.json();
      assert.strictEqual(cdSameJson.cooldownHours, 24);
      assert.strictEqual(cdSameJson.statuses[leadIdStr]?.sameTemplateBlocked, true);
      assert.strictEqual(cdSameJson.statuses[leadIdStr]?.sentTemplates?.length, 1);

      const cdDiffRes = await fetch(`${BASE_URL}/api/admin/whatsapp/check-cooldown`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ leadIds: [leadIdStr], templateName: 'fallback_followup_v1', language: 'en_US' }),
      });
      const cdDiffJson = await cdDiffRes.json();
      assert.strictEqual(cdDiffJson.statuses[leadIdStr]?.sameTemplateBlocked, false);

      // 3. Second manual send of SAME template (hello_world) with enforceCooldown: true skips it
      const send2 = await fetch(`${BASE_URL}/api/admin/whatsapp/send-manual`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          leadIds: [leadIdStr],
          mode: 'single',
          templateName: 'hello_world',
          language: 'en_US',
          enforceCooldown: true,
        }),
      });
      const s2Json = await send2.json();
      assert.strictEqual(s2Json.sentCount, 0);
      assert.strictEqual(s2Json.skippedCooldownCount, 1);
      assert.strictEqual(mockApi.behavior.sendLog.length, 1);

      // 4. Manual send of a DIFFERENT template (fallback_followup_v1) with enforceCooldown: true SUCCEEDS
      const sendDifferent = await fetch(`${BASE_URL}/api/admin/whatsapp/send-manual`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          leadIds: [leadIdStr],
          mode: 'single',
          templateName: 'fallback_followup_v1',
          language: 'en_US',
          variableMappings: {
            'body.1': { source: 'lead.name' },
            'body.2': { source: 'lead.company' },
          },
          enforceCooldown: true,
        }),
      });
      const sDiffJson = await sendDifferent.json();
      assert.strictEqual(sDiffJson.sentCount, 1, 'Different template manually selected by admin must be sent');
      assert.strictEqual(mockApi.behavior.sendLog.length, 2);
      assert.strictEqual(mockApi.behavior.sendLog[1].name, 'fallback_followup_v1');

      // 5. Explicit override (enforceCooldown: false) allows admin to resend even same template (hello_world)
      const sendOverride = await fetch(`${BASE_URL}/api/admin/whatsapp/send-manual`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          leadIds: [leadIdStr],
          mode: 'single',
          templateName: 'hello_world',
          language: 'en_US',
          enforceCooldown: false,
        }),
      });
      const sOverrideJson = await sendOverride.json();
      assert.strictEqual(sOverrideJson.sentCount, 1);
      assert.strictEqual(mockApi.behavior.sendLog.length, 3);
    });

    // Clean up test database
    await db.dropDatabase();
  } finally {
    stopWhatsappFallbackWorker();
    stopScheduledPublishWorker();
    if (appServer) {
      appServer.closeAllConnections?.();
      await new Promise((r) => appServer.close(r));
    }
    mockApi.server.closeAllConnections?.();
    await new Promise((r) => mockApi.server.close(r));
    await closeRedis();
    await closeDB();
  }

  console.log(`\n===============================================================`);
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log(`===============================================================\n`);

  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(async (err) => {
  console.error('Fatal test failure:', err);
  await closeDB();
  process.exit(1);
});
