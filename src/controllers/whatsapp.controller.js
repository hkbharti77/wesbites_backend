import { ObjectId } from 'mongodb';
import { getDb } from '../db/connection.js';
import { logAuditEvent } from '../services/audit.service.js';
import {
  getAdminWhatsappSettings,
  saveWhatsappSettings,
  listWhatsappTemplates,
  getWhatsappTemplateDetails,
  previewWhatsappTemplate,
  resolveTemplateValues,
  extractFallbackFieldsFromComponents,
} from '../services/whatsapp.service.js';
import {
  WHATSAPP_JOBS_COLLECTION,
  manualSendWhatsappToLeads,
  processDueWhatsappJobs,
  triggerOpportunisticWhatsappQueueCheck,
  checkLeadsWhatsappCooldownStatus,
} from '../services/whatsappDispatch.service.js';

const VALID_LEAD_STATUSES = new Set([
  'new',
  'contacted',
  'client_replied',
  'in_progress',
  'qualified',
  'converted',
  'closed',
  'spam',
]);

/* ── GET /api/admin/whatsapp/config ───────────────────────────────────────── */
export async function getWhatsappConfig(req, res) {
  try {
    const settings = await getAdminWhatsappSettings();
    return res.status(200).json({ settings });
  } catch (err) {
    console.error('Get WhatsApp Config Error:', err);
    return res.status(500).json({ error: 'Failed to load WhatsApp configuration.', code: 'SERVER_ERROR' });
  }
}

/* ── PUT /api/admin/whatsapp/config ───────────────────────────────────────── */
export async function updateWhatsappConfig(req, res) {
  try {
    const settings = await saveWhatsappSettings(req.body || {}, req.user?.email || 'admin');

    await logAuditEvent({
      actorUserId: req.user?.id,
      actorEmail: req.user?.email,
      action: 'WHATSAPP_CONFIG_UPDATED',
      targetType: 'site_settings',
      targetId: 'whatsapp_automation',
      outcome: 'SUCCESS',
      metadata: {
        enabled: settings.enabled,
        retryGapMinutes: settings.retryGapMinutes,
        channelScope: settings.channelScope,
        configuredTemplates: settings.templates
          .filter((t) => t.name)
          .map((t) => ({ slot: t.slot, name: t.name, language: t.language, enabled: t.enabled })),
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    return res.status(200).json({
      success: true,
      message: 'WhatsApp 3-template automation configuration saved.',
      settings,
    });
  } catch (err) {
    console.error('Update WhatsApp Config Error:', err);
    return res.status(500).json({ error: 'Failed to save WhatsApp configuration.', code: 'SERVER_ERROR' });
  }
}

/* ── GET /api/admin/whatsapp/templates ────────────────────────────────────── */
export async function getWhatsappTemplates(req, res) {
  try {
    const cursor = req.query.cursor || null;
    const fetchAll = req.query.fetchAll !== 'false';
    const result = await listWhatsappTemplates({ cursor, fetchAll });

    if (!result.ok) {
      return res.status(result.status || 502).json({
        error: result.error || 'Failed to fetch templates from GyanVaniAI WhatsApp API.',
        code: result.code || 'WHATSAPP_API_ERROR',
        traceId: result.traceId || null,
      });
    }

    return res.status(200).json({
      templates: result.templates,
      nextCursor: result.nextCursor || null,
    });
  } catch (err) {
    console.error('List WhatsApp Templates Error:', err);
    return res.status(500).json({ error: 'Failed to retrieve WhatsApp templates.', code: 'SERVER_ERROR' });
  }
}

/* ── GET /api/admin/whatsapp/templates/:name/:language ────────────────────── */
export async function getWhatsappTemplateByNameAndLanguage(req, res) {
  try {
    const { name, language } = req.params;
    const result = await getWhatsappTemplateDetails(name, language);

    if (result.ok) {
      return res.status(200).json({
        template: result.template,
        fields: result.fields,
        unsupported: false,
      });
    }

    // If external API rejected detail lookup (e.g., FLOW button 400 error),
    // try matching from the list endpoint so the admin sees components & clear warning.
    if (result.unsupported) {
      const listRes = await listWhatsappTemplates({ fetchAll: true });
      const matched = listRes.ok
        ? (listRes.templates || []).find((t) => t.name === name && t.language === language)
        : null;

      return res.status(200).json({
        template: matched || { name, language, components: [] },
        fields: matched ? extractFallbackFieldsFromComponents(matched.components) : [],
        unsupported: true,
        warning: result.error,
        traceId: result.traceId || null,
      });
    }

    return res.status(result.status || 502).json({
      error: result.error || 'Failed to fetch WhatsApp template details.',
      code: result.code || 'WHATSAPP_API_ERROR',
      traceId: result.traceId || null,
    });
  } catch (err) {
    console.error('Get Single WhatsApp Template Error:', err);
    return res.status(500).json({ error: 'Failed to retrieve template details.', code: 'SERVER_ERROR' });
  }
}

/* ── POST /api/admin/whatsapp/templates/:name/:language/preview ───────────── */
export async function previewWhatsappTemplateController(req, res) {
  try {
    const { name, language } = req.params;
    const { values = {}, variableMappings = null, leadId = null, sampleLead = null } = req.body || {};

    let effectiveValues = values && typeof values === 'object' ? { ...values } : {};

    if (variableMappings && typeof variableMappings === 'object') {
      let leadDoc = sampleLead || {
        _id: 'SAMPLE01',
        name: 'Alex Sharma',
        email: 'alex@example.com',
        phone: '+919876543210',
        company: 'Acme Corp',
        subject: 'AI Automation Demo',
        message: 'Interested in WhatsApp automation.',
        channel: 'crm',
        source: 'website_contact',
      };

      if (leadId && ObjectId.isValid(leadId)) {
        const db = getDb();
        const found = await db.collection('contact_leads').findOne({ _id: new ObjectId(leadId) });
        if (found) leadDoc = found;
      }

      effectiveValues = resolveTemplateValues({ variableMappings }, leadDoc, effectiveValues);
    }

    const result = await previewWhatsappTemplate(name, language, effectiveValues);

    if (!result.ok) {
      return res.status(result.status || 400).json({
        error: result.error || 'Failed to preview WhatsApp template.',
        code: result.code || 'WHATSAPP_PREVIEW_ERROR',
        traceId: result.traceId || null,
        resolvedValues: effectiveValues,
      });
    }

    return res.status(200).json({
      components: result.components,
      resolvedValues: effectiveValues,
    });
  } catch (err) {
    console.error('Preview WhatsApp Template Error:', err);
    return res.status(500).json({ error: 'Failed to preview WhatsApp template.', code: 'SERVER_ERROR' });
  }
}

/* ── POST /api/admin/whatsapp/send-manual ─────────────────────────────────── */
export async function sendManualWhatsappController(req, res) {
  try {
    const {
      leadIds,
      mode = 'single',
      templateName = '',
      language = '',
      variableMappings = {},
      customValues = {},
      newStatus = null,
      enforceCooldown = true,
    } = req.body || {};

    if (!['single', 'fallback_chain'].includes(mode)) {
      return res.status(400).json({
        error: 'Invalid mode. Allowed values: single, fallback_chain.',
        code: 'INVALID_MODE',
      });
    }

    if (newStatus && !VALID_LEAD_STATUSES.has(newStatus)) {
      return res.status(400).json({
        error: 'Invalid lead status specified.',
        code: 'INVALID_STATUS',
      });
    }

    const result = await manualSendWhatsappToLeads({
      leadIds,
      mode,
      templateName,
      language,
      variableMappings,
      customValues,
      newStatus,
      enforceCooldown: enforceCooldown !== false,
      actor: req.user,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    return res.status(200).json(result);
  } catch (err) {
    console.error('Manual WhatsApp Send Error:', err);
    return res.status(err.statusCode || 500).json({
      error: err.message || 'Failed to send manual WhatsApp message.',
      code: err.code || 'WHATSAPP_MANUAL_SEND_ERROR',
    });
  }
}

/* ── GET /api/admin/whatsapp/jobs ─────────────────────────────────────────── */
export async function getWhatsappDispatchJobs(req, res) {
  try {
    // Advance due retries opportunistically (throttled every 30s)
    triggerOpportunisticWhatsappQueueCheck(30000);

    const db = getDb();
    const jobsCol = db.collection(WHATSAPP_JOBS_COLLECTION);

    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10)));
    const skip = (page - 1) * limit;

    const conditions = [];
    if (req.query.status && req.query.status !== 'all') {
      conditions.push({ status: req.query.status });
    }
    if (req.query.mode && req.query.mode !== 'all') {
      conditions.push({ mode: req.query.mode });
    }
    if (req.query.leadId && ObjectId.isValid(req.query.leadId)) {
      conditions.push({ leadId: new ObjectId(req.query.leadId) });
    }
    if (req.query.search && req.query.search.trim()) {
      const s = req.query.search.trim();
      conditions.push({
        $or: [
          { leadName: { $regex: s, $options: 'i' } },
          { leadEmail: { $regex: s, $options: 'i' } },
          { toPhone: { $regex: s, $options: 'i' } },
          { 'succeededTemplate.name': { $regex: s, $options: 'i' } },
        ],
      });
    }

    const filter = conditions.length === 0 ? {} : conditions.length === 1 ? conditions[0] : { $and: conditions };

    const [jobs, total, completed, scheduled, failed, cancelled, skippedCooldown, dueNow] = await Promise.all([
      jobsCol.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      jobsCol.countDocuments(filter),
      jobsCol.countDocuments({ status: 'completed' }),
      jobsCol.countDocuments({ status: 'scheduled' }),
      jobsCol.countDocuments({ status: 'failed' }),
      jobsCol.countDocuments({ status: 'cancelled' }),
      jobsCol.countDocuments({ status: 'skipped_cooldown' }),
      jobsCol.countDocuments({ status: 'scheduled', nextAttemptAt: { $lte: new Date() } }),
    ]);

    return res.status(200).json({
      jobs,
      stats: {
        total: completed + scheduled + failed + cancelled + skippedCooldown,
        completed,
        scheduled,
        failed,
        cancelled,
        skippedCooldown,
        dueNow,
      },
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      },
    });
  } catch (err) {
    console.error('Get WhatsApp Jobs Error:', err);
    return res.status(500).json({ error: 'Failed to retrieve WhatsApp dispatch logs.', code: 'SERVER_ERROR' });
  }
}

/* ── POST /api/admin/whatsapp/check-cooldown ──────────────────────────────── */
export async function checkWhatsappCooldownController(req, res) {
  try {
    const { leadIds = [], templateName = '', language = '' } = req.body || {};
    const result = await checkLeadsWhatsappCooldownStatus(leadIds, templateName, language);
    return res.status(200).json(result);
  } catch (err) {
    console.error('Check WhatsApp Cooldown Error:', err);
    return res.status(500).json({ error: 'Failed to check cooldown status.', code: 'SERVER_ERROR' });
  }
}

/* ── POST /api/admin/whatsapp/jobs/process ────────────────────────────────── */
export async function triggerProcessWhatsappQueue(req, res) {
  try {
    const forceAllScheduled = Boolean(req.body?.forceAllScheduled);
    const summary = await processDueWhatsappJobs({ forceAllScheduled, limit: 50 });

    await logAuditEvent({
      actorUserId: req.user?.id,
      actorEmail: req.user?.email,
      action: 'WHATSAPP_QUEUE_PROCESSED',
      targetType: 'whatsapp_dispatch_jobs',
      outcome: 'SUCCESS',
      metadata: { forceAllScheduled, ...summary },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    return res.status(200).json({
      success: true,
      summary,
    });
  } catch (err) {
    console.error('Process WhatsApp Queue Error:', err);
    return res.status(500).json({ error: 'Failed to process WhatsApp retry queue.', code: 'SERVER_ERROR' });
  }
}

/* ── POST /api/admin/whatsapp/jobs/:id/cancel ─────────────────────────────── */
export async function cancelWhatsappJob(req, res) {
  try {
    const { id } = req.params;
    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid job ID.', code: 'INVALID_ID' });
    }

    const db = getDb();
    const jobsCol = db.collection(WHATSAPP_JOBS_COLLECTION);
    const now = new Date();

    const result = await jobsCol.findOneAndUpdate(
      { _id: new ObjectId(id), status: 'scheduled' },
      {
        $set: {
          status: 'cancelled',
          nextAttemptAt: null,
          lastError: `Cancelled by admin (${req.user?.email || 'staff'})`,
          updatedAt: now,
        },
      },
      { returnDocument: 'after' }
    );

    const updated = result?.value ?? (result && result._id ? result : null);
    if (!updated) {
      return res.status(404).json({
        error: 'Scheduled WhatsApp job not found or no longer in scheduled state.',
        code: 'NOT_FOUND',
      });
    }

    if (updated.leadId) {
      await db.collection('contact_leads').updateOne(
        { _id: updated.leadId },
        {
          $set: {
            whatsappStatus: 'cancelled',
            whatsappNextRetryAt: null,
            updatedAt: now,
          },
        }
      );
    }

    await logAuditEvent({
      actorUserId: req.user?.id,
      actorEmail: req.user?.email,
      action: 'WHATSAPP_JOB_CANCELLED',
      targetType: 'whatsapp_dispatch_jobs',
      targetId: id,
      outcome: 'SUCCESS',
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    return res.status(200).json({
      success: true,
      message: 'Scheduled fallback retry cancelled.',
      job: updated,
    });
  } catch (err) {
    console.error('Cancel WhatsApp Job Error:', err);
    return res.status(500).json({ error: 'Failed to cancel WhatsApp job.', code: 'SERVER_ERROR' });
  }
}

/* ── Cron / Webhook Endpoint for Serverless Queue Execution ───────────────── */
export async function handleWhatsappQueueWebhook(req, res) {
  try {
    const configuredSecret = (process.env.WHATSAPP_WORKER_SECRET || process.env.CRON_SECRET || '').trim();
    if (configuredSecret) {
      const authHeader = req.headers.authorization || '';
      const headerSecret = req.headers['x-worker-secret'] || req.query?.secret || '';
      const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (bearerToken !== configuredSecret && headerSecret !== configuredSecret) {
        return res.status(401).json({ error: 'Unauthorized worker invocation.', code: 'UNAUTHORIZED' });
      }
    }

    const summary = await processDueWhatsappJobs({ limit: 50 });
    return res.status(200).json({ success: true, summary });
  } catch (err) {
    console.error('WhatsApp Queue Webhook Error:', err);
    return res.status(500).json({ error: 'Failed to process WhatsApp queue.', code: 'SERVER_ERROR' });
  }
}
