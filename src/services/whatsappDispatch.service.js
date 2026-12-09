import { ObjectId } from 'mongodb';
import { getDb } from '../db/connection.js';
import { logAuditEvent } from './audit.service.js';
import {
  getEffectiveWhatsappConfig,
  MAX_FALLBACK_TEMPLATES,
  normalizeWhatsappPhone,
  resolveTemplateValues,
  sendWhatsappTemplate,
} from './whatsapp.service.js';

export const WHATSAPP_JOBS_COLLECTION = 'whatsapp_dispatch_jobs';
export const WHATSAPP_LOCKS_COLLECTION = 'whatsapp_phone_locks';

let fallbackWorkerTimer = null;
let isProcessingQueue = false;
let lastOpportunisticPollAt = 0;

/**
 * Acquires a short-lived atomic per-phone mutex to prevent concurrent duplicate sends.
 */
async function acquirePhoneDispatchLock(db, normalizedPhone, ttlMs = 30000) {
  if (!db || !normalizedPhone) return true;
  const locksCol = db.collection(WHATSAPP_LOCKS_COLLECTION);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);
  try {
    await locksCol.findOneAndUpdate(
      { _id: normalizedPhone, expiresAt: { $lte: now } },
      { $set: { expiresAt, lockedAt: now } },
      { upsert: true }
    );
    return true;
  } catch (err) {
    if (err?.code === 11000) {
      return false;
    }
    throw err;
  }
}

async function releasePhoneDispatchLock(db, normalizedPhone) {
  if (!db || !normalizedPhone) return;
  try {
    await db.collection(WHATSAPP_LOCKS_COLLECTION).deleteOne({ _id: normalizedPhone });
  } catch {
    // Non-fatal; TTL index cleans up automatically
  }
}

export function makeWhatsappTemplateKey(name, language = 'en_US') {
  return `${String(name || '').trim()}::${String(language || 'en_US').trim()}`;
}

function extractSucceededTemplate(job) {
  if (job?.succeededTemplate?.name) {
    return {
      name: job.succeededTemplate.name,
      language: job.succeededTemplate.language || 'en_US',
      attemptedAt: job.succeededTemplate.attemptedAt || job.updatedAt || job.createdAt,
      jobId: job._id ? job._id.toString() : null,
      mode: job.mode || 'auto_lead_fallback',
    };
  }
  const fallbackFirst = Array.isArray(job?.templates) ? job.templates[0] : null;
  if (job?.status === 'completed' && fallbackFirst?.name) {
    return {
      name: fallbackFirst.name,
      language: fallbackFirst.language || 'en_US',
      attemptedAt: job.updatedAt || job.createdAt,
      jobId: job._id ? job._id.toString() : null,
      mode: job.mode || 'auto_lead_fallback',
    };
  }
  return null;
}

/**
 * Inspects a normalized phone number's WhatsApp dispatches within the configured cooldown window
 * (default 24 hours): returns delivered template keys, fallback count, and any active pending job.
 */
export async function getRecentPhoneWhatsappActivity(db, normalizedPhone, cooldownHours = 24) {
  const empty = {
    recentJobs: [],
    completedJobs: [],
    fallbackCompletedCount: 0,
    totalCompletedCount: 0,
    activePendingJob: null,
    sentTemplates: [],
    sentTemplateMap: new Map(),
  };

  if (!db || !normalizedPhone || !Number.isFinite(Number(cooldownHours)) || Number(cooldownHours) <= 0) {
    return empty;
  }

  const cutoff = new Date(Date.now() - Number(cooldownHours) * 60 * 60 * 1000);
  const recentJobs = await db
    .collection(WHATSAPP_JOBS_COLLECTION)
    .find({
      toPhone: normalizedPhone,
      $or: [
        { status: 'completed', 'succeededTemplate.attemptedAt': { $gte: cutoff } },
        { status: 'completed', updatedAt: { $gte: cutoff } },
        { status: { $in: ['scheduled', 'processing'] }, createdAt: { $gte: cutoff } },
      ],
    })
    .sort({ updatedAt: -1, createdAt: -1 })
    .toArray();

  const completedJobs = [];
  let activePendingJob = null;
  let fallbackCompletedCount = 0;
  const sentTemplateMap = new Map();
  const sentTemplates = [];

  for (const job of recentJobs) {
    if (job.status === 'scheduled' || job.status === 'processing') {
      if (!activePendingJob) activePendingJob = job;
      continue;
    }

    if (job.status === 'completed') {
      completedJobs.push(job);
      if (job.mode !== 'manual_single') {
        fallbackCompletedCount++;
      }

      const tplInfo = extractSucceededTemplate(job);
      if (tplInfo?.name) {
        const key = makeWhatsappTemplateKey(tplInfo.name, tplInfo.language);
        if (!sentTemplateMap.has(key)) {
          const entry = { ...tplInfo, key };
          sentTemplateMap.set(key, entry);
          sentTemplates.push(entry);
        }
      }
    }
  }

  return {
    recentJobs,
    completedJobs,
    fallbackCompletedCount,
    totalCompletedCount: completedJobs.length,
    activePendingJob,
    sentTemplates,
    sentTemplateMap,
  };
}

/**
 * Records a skipped WhatsApp dispatch due to the active 24h per-template / per-phone guard.
 */
async function recordCooldownSkip({
  db,
  lead,
  normalizedPhone,
  cooldownHours,
  recentJob = null,
  templateName = null,
  language = null,
  skipReason = '',
  mode = 'auto_lead_fallback',
  initiatedBy = null,
}) {
  const now = new Date();
  const recentAt = recentJob?.succeededTemplate?.attemptedAt || recentJob?.updatedAt || recentJob?.createdAt || now;
  const reasonText =
    skipReason ||
    (templateName
      ? `Skipped (${cooldownHours}h same-template cooldown): "${templateName}" (${language || 'en_US'}) was already sent to ${normalizedPhone} at ${new Date(recentAt).toISOString()}.`
      : `Skipped (${cooldownHours}h cooldown): ${normalizedPhone} already exhausted recent WhatsApp dispatches (${new Date(recentAt).toISOString()}).`);

  const skipJobDoc = {
    leadId: typeof lead._id === 'string' ? new ObjectId(lead._id) : lead._id,
    leadName: lead.name || '',
    leadEmail: lead.email || '',
    toPhone: normalizedPhone,
    channel: lead.channel || 'crm',
    source: lead.source || 'website_contact',
    mode,
    retryGapMs: 0,
    templates: [],
    currentStepIndex: 0,
    totalSteps: 0,
    status: 'skipped_cooldown',
    attempts: [],
    succeededTemplate: null,
    blockedTemplateName: templateName || null,
    blockedTemplateLanguage: language || null,
    nextAttemptAt: null,
    exhaustedAt: null,
    cooldownHours,
    cooldownSourceJobId: recentJob?._id ? recentJob._id.toString() : null,
    lastError: reasonText,
    lockedAt: null,
    initiatedBy,
    createdAt: now,
    updatedAt: now,
  };

  const insertRes = await db.collection(WHATSAPP_JOBS_COLLECTION).insertOne(skipJobDoc);

  await recordWhatsappOutcomeOnLead(lead._id, {
    whatsappStatus: 'skipped_cooldown',
    whatsappNextRetryAt: null,
    noteText: `⏸️ WhatsApp send skipped (${cooldownHours}h same-template cooldown): ${reasonText}`,
    logEntry: {
      jobId: insertRes.insertedId.toString(),
      mode,
      to: normalizedPhone,
      templateName: templateName || null,
      language: language || null,
      status: 'skipped_cooldown',
      error: reasonText,
      cooldownHours,
      cooldownSourceJobId: recentJob?._id ? recentJob._id.toString() : null,
    },
  });

  await logAuditEvent({
    action: 'WHATSAPP_SKIPPED_COOLDOWN',
    targetType: 'contact_lead',
    targetId: lead._id ? lead._id.toString() : null,
    outcome: 'SUCCESS',
    metadata: {
      mode,
      toPhone: normalizedPhone,
      templateName: templateName || null,
      language: language || null,
      cooldownHours,
      cooldownSourceJobId: recentJob?._id ? recentJob._id.toString() : null,
    },
  });

  return {
    jobId: insertRes.insertedId.toString(),
    reasonText,
  };
}

/**
 * Appends a human-readable timeline note & structured WhatsApp delivery log to the lead record.
 */
async function recordWhatsappOutcomeOnLead(leadId, {
  whatsappStatus,
  whatsappNextRetryAt = null,
  noteText,
  logEntry = null,
}) {
  if (!leadId) return;
  try {
    const db = getDb();
    const leadsCol = db.collection('contact_leads');
    const objId = typeof leadId === 'string' ? new ObjectId(leadId) : leadId;
    const now = new Date();

    const setFields = {
      whatsappStatus,
      whatsappNextRetryAt,
      updatedAt: now,
    };
    if (whatsappStatus === 'sent') {
      setFields.whatsappLastSentAt = now;
    }

    const updateDoc = { $set: setFields };
    const pushFields = {};

    if (noteText) {
      pushFields.notes = {
        _id: new ObjectId(),
        type: 'whatsapp_outreach',
        note: noteText,
        authorName: 'WhatsApp AI Automation',
        authorUserId: null,
        createdAt: now,
      };
    }

    if (logEntry) {
      pushFields.whatsappLogs = {
        _id: new ObjectId(),
        ...logEntry,
        createdAt: now,
      };
    }

    if (Object.keys(pushFields).length > 0) {
      updateDoc.$push = pushFields;
    }

    await leadsCol.updateOne({ _id: objId }, updateDoc);
  } catch (err) {
    console.warn('[WhatsApp Lead Log Notice]:', err.message);
  }
}

/**
 * Executes the current step of a dispatch job and transitions state:
 * - Success => mark 'completed' and NEVER send subsequent fallback templates.
 * - Failure => if more templates remain, schedule next step after `retryGapMs` (default 10 min);
 *              if all templates (up to 3) are exhausted, mark 'failed' and stop permanently.
 */
async function executeJobStep(job, lead, config) {
  const db = getDb();
  const jobsCol = db.collection(WHATSAPP_JOBS_COLLECTION);

  const stepIndex = Number(job.currentStepIndex || 0);
  const stepNumber = stepIndex + 1;
  const totalSteps = Array.isArray(job.templates) ? job.templates.length : 0;
  const templateSlot = job.templates?.[stepIndex];
  const now = new Date();

  if (!templateSlot || !templateSlot.name || !templateSlot.language) {
    await jobsCol.updateOne(
      { _id: job._id },
      {
        $set: {
          status: 'failed',
          nextAttemptAt: null,
          lockedAt: null,
          exhaustedAt: now,
          lastError: `Missing template configuration at step ${stepNumber}.`,
          updatedAt: now,
        },
      }
    );
    return { status: 'failed', step: stepNumber, error: 'Missing template configuration.' };
  }

  const resolvedValues = resolveTemplateValues(templateSlot, lead);
  const sendRes = await sendWhatsappTemplate(
    templateSlot.name,
    templateSlot.language,
    job.toPhone,
    resolvedValues,
    config
  );

  const attemptRecord = {
    step: stepNumber,
    templateName: templateSlot.name,
    language: templateSlot.language,
    values: resolvedValues,
    status: sendRes.ok ? 'success' : 'failed',
    httpStatus: sendRes.status || null,
    error: sendRes.ok ? null : (sendRes.error || 'Send failed'),
    traceId: sendRes.traceId || null,
    responseData: sendRes.ok ? (sendRes.data || null) : null,
    attemptedAt: now,
  };

  if (sendRes.ok) {
    // Primary or fallback template succeeded -> STOP IMMEDIATELY (do NOT send remaining templates)
    await jobsCol.updateOne(
      { _id: job._id },
      {
        $push: { attempts: attemptRecord },
        $set: {
          status: 'completed',
          succeededTemplate: {
            step: stepNumber,
            name: templateSlot.name,
            language: templateSlot.language,
            attemptedAt: now,
          },
          nextAttemptAt: null,
          lockedAt: null,
          lastError: null,
          updatedAt: now,
        },
      }
    );

    await recordWhatsappOutcomeOnLead(job.leadId, {
      whatsappStatus: 'sent',
      whatsappNextRetryAt: null,
      noteText: `✅ WhatsApp template "${templateSlot.name}" (${templateSlot.language}) sent via step ${stepNumber}/${totalSteps} to ${job.toPhone}. Subsequent fallback templates skipped.`,
      logEntry: {
        jobId: job._id.toString(),
        mode: job.mode || 'auto_lead_fallback',
        step: stepNumber,
        totalSteps,
        templateName: templateSlot.name,
        language: templateSlot.language,
        to: job.toPhone,
        values: resolvedValues,
        status: 'sent',
        responseData: sendRes.data || null,
      },
    });

    await logAuditEvent({
      action: 'WHATSAPP_TEMPLATE_SENT',
      targetType: 'contact_lead',
      targetId: job.leadId ? job.leadId.toString() : null,
      outcome: 'SUCCESS',
      metadata: {
        jobId: job._id.toString(),
        step: stepNumber,
        totalSteps,
        templateName: templateSlot.name,
        language: templateSlot.language,
        to: job.toPhone,
      },
    });

    return {
      status: 'completed',
      step: stepNumber,
      templateName: templateSlot.name,
      language: templateSlot.language,
      jobId: job._id.toString(),
    };
  }

  // Step failed -> check if next fallback template exists
  const nextIndex = stepIndex + 1;
  const retryGapMs = Number(job.retryGapMs || (config.retryGapMinutes || 10) * 60 * 1000);

  if (nextIndex < totalSteps) {
    const nextTemplate = job.templates[nextIndex];
    const nextAttemptAt = new Date(Date.now() + retryGapMs);
    const gapMinutesLabel = Math.round((retryGapMs / 60000) * 10) / 10;

    await jobsCol.updateOne(
      { _id: job._id },
      {
        $push: { attempts: attemptRecord },
        $set: {
          status: 'scheduled',
          currentStepIndex: nextIndex,
          nextAttemptAt,
          lockedAt: null,
          lastError: attemptRecord.error,
          updatedAt: now,
        },
      }
    );

    await recordWhatsappOutcomeOnLead(job.leadId, {
      whatsappStatus: 'retry_scheduled',
      whatsappNextRetryAt: nextAttemptAt,
      noteText: `⚠️ WhatsApp step ${stepNumber}/${totalSteps} ("${templateSlot.name}") failed: ${attemptRecord.error}. Fallback "${nextTemplate.name}" scheduled in ${gapMinutesLabel} min.`,
      logEntry: {
        jobId: job._id.toString(),
        mode: job.mode || 'auto_lead_fallback',
        step: stepNumber,
        totalSteps,
        templateName: templateSlot.name,
        language: templateSlot.language,
        to: job.toPhone,
        values: resolvedValues,
        status: 'failed',
        error: attemptRecord.error,
        traceId: attemptRecord.traceId,
        nextRetryAt: nextAttemptAt,
      },
    });

    await logAuditEvent({
      action: 'WHATSAPP_TEMPLATE_RETRY_SCHEDULED',
      targetType: 'contact_lead',
      targetId: job.leadId ? job.leadId.toString() : null,
      outcome: 'FAILURE',
      metadata: {
        jobId: job._id.toString(),
        failedStep: stepNumber,
        failedTemplate: templateSlot.name,
        error: attemptRecord.error,
        nextStep: nextIndex + 1,
        nextTemplate: nextTemplate.name,
        nextAttemptAt,
      },
    });

    return {
      status: 'scheduled',
      step: stepNumber,
      nextStep: nextIndex + 1,
      nextAttemptAt,
      error: attemptRecord.error,
      jobId: job._id.toString(),
    };
  }

  // Final template (e.g. 3rd template) failed -> DO NOT try again
  await jobsCol.updateOne(
    { _id: job._id },
    {
      $push: { attempts: attemptRecord },
      $set: {
        status: 'failed',
        nextAttemptAt: null,
        lockedAt: null,
        exhaustedAt: now,
        lastError: attemptRecord.error,
        updatedAt: now,
      },
    }
  );

  await recordWhatsappOutcomeOnLead(job.leadId, {
    whatsappStatus: 'failed',
    whatsappNextRetryAt: null,
    noteText: `❌ WhatsApp final fallback step ${stepNumber}/${totalSteps} ("${templateSlot.name}") failed: ${attemptRecord.error}. All fallback templates exhausted — stopped sending.`,
    logEntry: {
      jobId: job._id.toString(),
      mode: job.mode || 'auto_lead_fallback',
      step: stepNumber,
      totalSteps,
      templateName: templateSlot.name,
      language: templateSlot.language,
      to: job.toPhone,
      values: resolvedValues,
      status: 'failed',
      error: attemptRecord.error,
      traceId: attemptRecord.traceId,
    },
  });

  await logAuditEvent({
    action: 'WHATSAPP_FALLBACK_EXHAUSTED',
    targetType: 'contact_lead',
    targetId: job.leadId ? job.leadId.toString() : null,
    outcome: 'FAILURE',
    metadata: {
      jobId: job._id.toString(),
      totalSteps,
      finalTemplate: templateSlot.name,
      error: attemptRecord.error,
    },
  });

  return {
    status: 'failed',
    step: stepNumber,
    error: attemptRecord.error,
    jobId: job._id.toString(),
  };
}

/**
 * Triggers the 3-template WhatsApp fallback sequence when a new lead/form is submitted.
 * Immediately tries Template #1; schedules Template #2 (+10 min) and Template #3 (+20 min) only on failure.
 */
export async function triggerLeadWhatsappWorkflow(
  lead,
  { mode = 'auto_lead_fallback', enforceCooldown = true, initiatedBy = null } = {}
) {
  const db = getDb();
  let lockAcquired = false;
  let normalizedPhone = null;

  try {
    if (!lead || !lead._id) {
      return { triggered: false, reason: 'invalid_lead' };
    }

    const config = await getEffectiveWhatsappConfig();
    if (mode === 'auto_lead_fallback' && !config.enabled) {
      return { triggered: false, reason: 'automation_disabled' };
    }

    if (!config.apiKey) {
      return { triggered: false, reason: 'api_key_missing' };
    }

    if (mode === 'auto_lead_fallback' && config.channelScope !== 'all') {
      const leadChannel = (lead.channel || 'crm').toLowerCase();
      if (leadChannel !== config.channelScope) {
        return { triggered: false, reason: 'channel_excluded' };
      }
    }

    const activeTemplates = (config.templates || [])
      .slice(0, 3)
      .filter((t) => t && t.enabled !== false && t.name && t.language);

    if (activeTemplates.length === 0) {
      return { triggered: false, reason: 'no_templates_configured' };
    }

    normalizedPhone = normalizeWhatsappPhone(lead.phone, config.defaultCountryCode);
    if (!normalizedPhone) {
      await recordWhatsappOutcomeOnLead(lead._id, {
        whatsappStatus: 'skipped_no_phone',
        whatsappNextRetryAt: null,
      });
      return { triggered: false, reason: 'no_valid_phone' };
    }

    let templatesToDispatch = activeTemplates;
    const cooldownHours = Number(config.cooldownHours ?? 24);
    if (enforceCooldown && cooldownHours > 0) {
      lockAcquired = await acquirePhoneDispatchLock(db, normalizedPhone);
      if (!lockAcquired) {
        const skipInfo = await recordCooldownSkip({
          db,
          lead,
          normalizedPhone,
          cooldownHours,
          skipReason: `Concurrent WhatsApp dispatch is currently in progress for ${normalizedPhone}.`,
          mode,
          initiatedBy,
        });
        return {
          triggered: false,
          reason: 'cooldown_active',
          error: skipInfo.reasonText,
          jobId: skipInfo.jobId,
        };
      }

      const activity = await getRecentPhoneWhatsappActivity(db, normalizedPhone, cooldownHours);
      if (activity.activePendingJob) {
        const skipInfo = await recordCooldownSkip({
          db,
          lead,
          normalizedPhone,
          cooldownHours,
          recentJob: activity.activePendingJob,
          skipReason: `An active fallback dispatch (${activity.activePendingJob.status}) is already running for ${normalizedPhone}.`,
          mode,
          initiatedBy,
        });
        return {
          triggered: false,
          reason: 'cooldown_active',
          error: skipInfo.reasonText,
          jobId: skipInfo.jobId,
        };
      }

      if (activity.fallbackCompletedCount >= MAX_FALLBACK_TEMPLATES) {
        const skipInfo = await recordCooldownSkip({
          db,
          lead,
          normalizedPhone,
          cooldownHours,
          recentJob: activity.completedJobs[0] || null,
          skipReason: `${normalizedPhone} already received ${activity.fallbackCompletedCount}/${MAX_FALLBACK_TEMPLATES} form template sends in the last ${cooldownHours}h.`,
          mode,
          initiatedBy,
        });
        return {
          triggered: false,
          reason: 'cooldown_active',
          error: skipInfo.reasonText,
          jobId: skipInfo.jobId,
        };
      }

      templatesToDispatch = activeTemplates.filter(
        (t) => !activity.sentTemplateMap.has(makeWhatsappTemplateKey(t.name, t.language))
      );

      if (templatesToDispatch.length === 0) {
        const skipInfo = await recordCooldownSkip({
          db,
          lead,
          normalizedPhone,
          cooldownHours,
          recentJob: activity.completedJobs[0] || null,
          skipReason: `All configured fallback templates (${activeTemplates.map((t) => t.name).join(', ')}) were already sent to ${normalizedPhone} within the last ${cooldownHours}h.`,
          mode,
          initiatedBy,
        });
        return {
          triggered: false,
          reason: 'cooldown_active',
          error: skipInfo.reasonText,
          jobId: skipInfo.jobId,
        };
      }
    }

    const jobsCol = db.collection(WHATSAPP_JOBS_COLLECTION);
    const now = new Date();
    const retryGapMs = Math.max(1, Number(config.retryGapMinutes) || 10) * 60 * 1000;

    const jobDoc = {
      leadId: typeof lead._id === 'string' ? new ObjectId(lead._id) : lead._id,
      leadName: lead.name || '',
      leadEmail: lead.email || '',
      toPhone: normalizedPhone,
      channel: lead.channel || 'crm',
      source: lead.source || 'website_contact',
      mode,
      retryGapMs,
      templates: templatesToDispatch,
      currentStepIndex: 0,
      totalSteps: templatesToDispatch.length,
      status: 'processing',
      attempts: [],
      succeededTemplate: null,
      nextAttemptAt: null,
      exhaustedAt: null,
      lastError: null,
      lockedAt: now,
      initiatedBy,
      createdAt: now,
      updatedAt: now,
    };

    const insertRes = await jobsCol.insertOne(jobDoc);
    jobDoc._id = insertRes.insertedId;

    const outcome = await executeJobStep(jobDoc, lead, config);
    return {
      triggered: true,
      ...outcome,
    };
  } catch (err) {
    console.error('[WhatsApp Workflow Trigger Error]:', err.message);
    return { triggered: false, reason: 'internal_error', error: err.message };
  } finally {
    if (lockAcquired && normalizedPhone) {
      await releasePhoneDispatchLock(db, normalizedPhone);
    }
  }
}

/**
 * Processes due scheduled fallback retries (step 2 after 10m, step 3 after another 10m).
 * Uses atomic findOneAndUpdate locking to guarantee zero duplicate dispatches.
 */
export async function processDueWhatsappJobs({ forceAllScheduled = false, limit = 25 } = {}) {
  if (isProcessingQueue && !forceAllScheduled) {
    return { processed: 0, skippedConcurrent: true };
  }

  isProcessingQueue = true;
  const summary = { processed: 0, completed: 0, rescheduled: 0, failed: 0, cancelled: 0 };

  try {
    const db = getDb();
    if (!db) return summary;

    const jobsCol = db.collection(WHATSAPP_JOBS_COLLECTION);
    const leadsCol = db.collection('contact_leads');
    const now = new Date();

    // Recover stale processing locks older than 5 minutes (e.g. crashed serverless invocation)
    const staleLockCutoff = new Date(now.getTime() - 5 * 60 * 1000);
    await jobsCol.updateMany(
      {
        status: 'processing',
        lockedAt: { $lt: staleLockCutoff },
      },
      {
        $set: {
          status: 'scheduled',
          nextAttemptAt: now,
          lockedAt: null,
          updatedAt: now,
        },
      }
    );

    const config = await getEffectiveWhatsappConfig();
    if (!config.apiKey) {
      return summary;
    }

    for (let i = 0; i < limit; i++) {
      const claimFilter = forceAllScheduled
        ? { status: 'scheduled' }
        : { status: 'scheduled', nextAttemptAt: { $lte: new Date() } };

      const claimRes = await jobsCol.findOneAndUpdate(
        claimFilter,
        {
          $set: {
            status: 'processing',
            lockedAt: new Date(),
            updatedAt: new Date(),
          },
        },
        {
          sort: { nextAttemptAt: 1, createdAt: 1 },
          returnDocument: 'after',
        }
      );

      const job = claimRes?.value ?? (claimRes && claimRes._id ? claimRes : null);
      if (!job) break;

      summary.processed++;

      const lead = job.leadId ? await leadsCol.findOne({ _id: job.leadId }) : null;
      if (!lead || lead.status === 'spam' || lead.anonymizedAt) {
        await jobsCol.updateOne(
          { _id: job._id },
          {
            $set: {
              status: 'cancelled',
              nextAttemptAt: null,
              lockedAt: null,
              lastError: !lead ? 'Lead deleted' : 'Lead marked as spam or anonymized',
              updatedAt: new Date(),
            },
          }
        );
        summary.cancelled++;
        continue;
      }

      const stepOutcome = await executeJobStep(job, lead, config);
      if (stepOutcome.status === 'completed') summary.completed++;
      else if (stepOutcome.status === 'scheduled') summary.rescheduled++;
      else summary.failed++;
    }

    return summary;
  } catch (err) {
    console.error('[WhatsApp Fallback Worker Error]:', err.message);
    return { ...summary, error: err.message };
  } finally {
    isProcessingQueue = false;
  }
}

/**
 * Throttled opportunistic poller so serverless or traffic-driven deployments also advance due retries
 * without impacting request latency.
 */
export function triggerOpportunisticWhatsappQueueCheck(minIntervalMs = 30000) {
  const now = Date.now();
  if (now - lastOpportunisticPollAt < minIntervalMs) return;
  lastOpportunisticPollAt = now;

  processDueWhatsappJobs({ limit: 10 }).catch((err) => {
    console.warn('[WhatsApp Opportunistic Queue Check]:', err.message);
  });
}

/**
 * Starts background polling worker for Node.js persistent servers (checks every 30s).
 */
export function startWhatsappFallbackWorker(intervalMs = 30000) {
  if (fallbackWorkerTimer) return;
  fallbackWorkerTimer = setInterval(() => {
    processDueWhatsappJobs({ limit: 25 }).catch((err) =>
      console.error('[WhatsApp Worker Error]:', err.message)
    );
  }, intervalMs);
  fallbackWorkerTimer.unref();
  console.log('💬 WhatsApp 3-Template Fallback Worker initialized (polling every 30s, 10m retry gap).');
}

export function stopWhatsappFallbackWorker() {
  if (fallbackWorkerTimer) {
    clearInterval(fallbackWorkerTimer);
    fallbackWorkerTimer = null;
  }
}

/**
 * Manually sends a selected WhatsApp template (or runs the configured 3-template fallback chain)
 * to one or multiple selected leads from the Admin Portal.
 */
export async function manualSendWhatsappToLeads({
  leadIds = [],
  mode = 'single',
  templateName = '',
  language = '',
  variableMappings = {},
  customValues = {},
  newStatus = null,
  enforceCooldown = true,
  actor = {},
  ipAddress = null,
  userAgent = null,
}) {
  if (!Array.isArray(leadIds) || leadIds.length === 0) {
    const err = new Error('Please select at least one lead.');
    err.statusCode = 400;
    err.code = 'NO_LEADS_SELECTED';
    throw err;
  }

  if (leadIds.length > 100) {
    const err = new Error('Maximum 100 leads can be processed in one manual batch.');
    err.statusCode = 400;
    err.code = 'BATCH_LIMIT_EXCEEDED';
    throw err;
  }

  const validObjectIds = leadIds
    .filter((id) => ObjectId.isValid(id))
    .map((id) => new ObjectId(id));

  if (validObjectIds.length === 0) {
    const err = new Error('No valid lead IDs provided.');
    err.statusCode = 400;
    err.code = 'INVALID_LEAD_IDS';
    throw err;
  }

  const config = await getEffectiveWhatsappConfig();
  if (!config.apiKey) {
    const err = new Error('WhatsApp API key (X-Template-Key) is not configured.');
    err.statusCode = 400;
    err.code = 'WHATSAPP_API_KEY_MISSING';
    throw err;
  }

  if (mode === 'single' && (!templateName || !language)) {
    const err = new Error('Template name and language are required for single-template manual send.');
    err.statusCode = 400;
    err.code = 'INVALID_TEMPLATE_REF';
    throw err;
  }

  const db = getDb();
  const leadsCol = db.collection('contact_leads');
  const jobsCol = db.collection(WHATSAPP_JOBS_COLLECTION);

  const leads = await leadsCol.find({ _id: { $in: validObjectIds } }).toArray();
  const leadMap = new Map(leads.map((l) => [l._id.toString(), l]));

  const results = [];
  let sentCount = 0;
  let scheduledCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let skippedCooldownCount = 0;
  const cooldownHours = Number(config.cooldownHours ?? 24);

  for (const rawId of leadIds) {
    const lead = leadMap.get(String(rawId));
    if (!lead) {
      skippedCount++;
      results.push({
        leadId: String(rawId),
        name: 'Unknown',
        status: 'skipped_not_found',
        error: 'Lead not found',
      });
      continue;
    }

    if (mode === 'fallback_chain') {
      const outcome = await triggerLeadWhatsappWorkflow(lead, {
        mode: 'manual_fallback',
        enforceCooldown,
        initiatedBy: actor?.email || 'admin',
      });

      if (!outcome.triggered) {
        if (outcome.reason === 'cooldown_active') {
          skippedCount++;
          skippedCooldownCount++;
          results.push({
            leadId: lead._id.toString(),
            name: lead.name,
            phone: lead.phone || null,
            status: 'skipped_cooldown',
            error: outcome.error,
            jobId: outcome.jobId,
          });
          continue;
        }
        if (outcome.reason === 'no_valid_phone') {
          skippedCount++;
        } else {
          failedCount++;
        }
        results.push({
          leadId: lead._id.toString(),
          name: lead.name,
          phone: lead.phone || null,
          status: outcome.reason || 'skipped',
          error: outcome.error || outcome.reason,
        });
      } else if (outcome.status === 'completed') {
        sentCount++;
        if (newStatus) {
          await leadsCol.updateOne({ _id: lead._id }, { $set: { status: newStatus, updatedAt: new Date() } });
        }
        results.push({
          leadId: lead._id.toString(),
          name: lead.name,
          phone: lead.phone,
          status: 'sent',
          step: outcome.step,
          templateName: outcome.templateName,
          jobId: outcome.jobId,
        });
      } else if (outcome.status === 'scheduled') {
        scheduledCount++;
        results.push({
          leadId: lead._id.toString(),
          name: lead.name,
          phone: lead.phone,
          status: 'retry_scheduled',
          nextStep: outcome.nextStep,
          nextAttemptAt: outcome.nextAttemptAt,
          error: outcome.error,
          jobId: outcome.jobId,
        });
      } else {
        failedCount++;
        results.push({
          leadId: lead._id.toString(),
          name: lead.name,
          phone: lead.phone,
          status: 'failed',
          error: outcome.error,
          jobId: outcome.jobId,
        });
      }
      continue;
    }

    // Mode: 'single' manual template dispatch
    const normalizedPhone = normalizeWhatsappPhone(lead.phone, config.defaultCountryCode);
    if (!normalizedPhone) {
      skippedCount++;
      results.push({
        leadId: lead._id.toString(),
        name: lead.name,
        phone: lead.phone || null,
        status: 'skipped_no_phone',
        error: 'Lead does not have a valid phone number.',
      });
      continue;
    }

    const targetTemplateKey = makeWhatsappTemplateKey(templateName, language);
    let singleLockAcquired = false;
    try {
      if (enforceCooldown && cooldownHours > 0) {
        singleLockAcquired = await acquirePhoneDispatchLock(db, normalizedPhone);
        if (!singleLockAcquired) {
          skippedCount++;
          skippedCooldownCount++;
          const skipInfo = await recordCooldownSkip({
            db,
            lead,
            normalizedPhone,
            cooldownHours,
            templateName,
            language,
            skipReason: `Concurrent WhatsApp send in progress for ${normalizedPhone}.`,
            mode: 'manual_single',
            initiatedBy: actor?.email || 'admin',
          });
          results.push({
            leadId: lead._id.toString(),
            name: lead.name,
            phone: normalizedPhone,
            status: 'skipped_cooldown',
            error: skipInfo.reasonText,
            jobId: skipInfo.jobId,
          });
          continue;
        }

        const activity = await getRecentPhoneWhatsappActivity(db, normalizedPhone, cooldownHours);
        const existingSameTemplate = activity.sentTemplateMap.get(targetTemplateKey);
        if (existingSameTemplate) {
          skippedCount++;
          skippedCooldownCount++;
          const sourceJob =
            activity.completedJobs.find((j) => j._id.toString() === existingSameTemplate.jobId) ||
            activity.completedJobs[0] ||
            null;
          const skipInfo = await recordCooldownSkip({
            db,
            lead,
            normalizedPhone,
            cooldownHours,
            recentJob: sourceJob,
            templateName,
            language,
            skipReason: `Template "${templateName}" (${language}) was already sent to ${normalizedPhone} at ${new Date(existingSameTemplate.attemptedAt).toISOString()} (${cooldownHours}h same-template cooldown). Select a different template to send again.`,
            mode: 'manual_single',
            initiatedBy: actor?.email || 'admin',
          });
          results.push({
            leadId: lead._id.toString(),
            name: lead.name,
            phone: normalizedPhone,
            status: 'skipped_cooldown',
            error: skipInfo.reasonText,
            jobId: skipInfo.jobId,
          });
          continue;
        }
      }

      const resolvedValues = resolveTemplateValues({ variableMappings }, lead, customValues);
      const sendRes = await sendWhatsappTemplate(templateName, language, normalizedPhone, resolvedValues, config);
      const now = new Date();

      const jobDoc = {
        leadId: lead._id,
        leadName: lead.name || '',
        leadEmail: lead.email || '',
        toPhone: normalizedPhone,
        channel: lead.channel || 'crm',
        source: lead.source || 'manual_admin',
        mode: 'manual_single',
        retryGapMs: 0,
        templates: [{ slot: 1, enabled: true, name: templateName, language, variableMappings }],
        currentStepIndex: 0,
        totalSteps: 1,
        status: sendRes.ok ? 'completed' : 'failed',
        attempts: [
          {
            step: 1,
            templateName,
            language,
            values: resolvedValues,
            status: sendRes.ok ? 'success' : 'failed',
            httpStatus: sendRes.status || null,
            error: sendRes.ok ? null : (sendRes.error || 'Send failed'),
            traceId: sendRes.traceId || null,
            responseData: sendRes.ok ? (sendRes.data || null) : null,
            attemptedAt: now,
          },
        ],
        succeededTemplate: sendRes.ok
          ? { step: 1, name: templateName, language, attemptedAt: now }
          : null,
        nextAttemptAt: null,
        exhaustedAt: sendRes.ok ? null : now,
        lastError: sendRes.ok ? null : (sendRes.error || 'Send failed'),
        lockedAt: null,
        initiatedBy: actor?.email || 'admin',
        createdAt: now,
        updatedAt: now,
      };

      const insertRes = await jobsCol.insertOne(jobDoc);

      if (sendRes.ok) {
        sentCount++;
        await recordWhatsappOutcomeOnLead(lead._id, {
          whatsappStatus: 'sent',
          whatsappNextRetryAt: null,
          noteText: `📲 Admin (${actor?.name || actor?.email || 'Staff'}) manually sent WhatsApp template "${templateName}" (${language}) to ${normalizedPhone}.`,
          logEntry: {
            jobId: insertRes.insertedId.toString(),
            mode: 'manual_single',
            step: 1,
            totalSteps: 1,
            templateName,
            language,
            to: normalizedPhone,
            values: resolvedValues,
            status: 'sent',
            initiatedBy: actor?.email || 'admin',
            responseData: sendRes.data || null,
          },
        });

        if (newStatus) {
          await leadsCol.updateOne({ _id: lead._id }, { $set: { status: newStatus, updatedAt: now } });
        }

        results.push({
          leadId: lead._id.toString(),
          name: lead.name,
          phone: normalizedPhone,
          status: 'sent',
          templateName,
          jobId: insertRes.insertedId.toString(),
        });
      } else {
        failedCount++;
        await recordWhatsappOutcomeOnLead(lead._id, {
          whatsappStatus: 'failed',
          whatsappNextRetryAt: null,
          noteText: `❌ Manual WhatsApp send ("${templateName}") to ${normalizedPhone} failed: ${sendRes.error}`,
          logEntry: {
            jobId: insertRes.insertedId.toString(),
            mode: 'manual_single',
            step: 1,
            totalSteps: 1,
            templateName,
            language,
            to: normalizedPhone,
            values: resolvedValues,
            status: 'failed',
            error: sendRes.error,
            traceId: sendRes.traceId || null,
            initiatedBy: actor?.email || 'admin',
          },
        });

        results.push({
          leadId: lead._id.toString(),
          name: lead.name,
          phone: normalizedPhone,
          status: 'failed',
          error: sendRes.error,
          traceId: sendRes.traceId || null,
          jobId: insertRes.insertedId.toString(),
        });
      }
    } finally {
      if (singleLockAcquired) {
        await releasePhoneDispatchLock(db, normalizedPhone);
      }
    }
  }

  await logAuditEvent({
    actorUserId: actor?.id,
    actorEmail: actor?.email,
    action: 'WHATSAPP_MANUAL_BATCH_SEND',
    targetType: 'contact_lead',
    outcome: failedCount === 0 && sentCount > 0 ? 'SUCCESS' : (sentCount > 0 || scheduledCount > 0 ? 'SUCCESS' : 'FAILURE'),
    metadata: {
      mode,
      templateName: mode === 'single' ? templateName : 'fallback_chain',
      language: mode === 'single' ? language : null,
      totalSelected: leadIds.length,
      sentCount,
      scheduledCount,
      failedCount,
      skippedCount,
      skippedCooldownCount,
      enforceCooldown,
    },
    ipAddress,
    userAgent,
  });

  return {
    success: true,
    totalSelected: leadIds.length,
    sentCount,
    scheduledCount,
    failedCount,
    skippedCount,
    skippedCooldownCount,
    results,
  };
}

/**
 * Returns per-lead 24h WhatsApp template history so the UI can block same-template duplicates
 * while allowing admins to manually dispatch different templates.
 */
export async function checkLeadsWhatsappCooldownStatus(leadIds = [], templateName = '', language = '') {
  const config = await getEffectiveWhatsappConfig();
  const cooldownHours = Number(config.cooldownHours ?? 24);
  const validObjectIds = (Array.isArray(leadIds) ? leadIds : [])
    .filter((id) => ObjectId.isValid(id))
    .map((id) => new ObjectId(id));

  if (validObjectIds.length === 0 || cooldownHours <= 0) {
    return { cooldownHours, maxTemplatesPer24h: MAX_FALLBACK_TEMPLATES, statuses: {} };
  }

  const db = getDb();
  const leads = await db.collection('contact_leads').find({ _id: { $in: validObjectIds } }).toArray();
  const phoneByLeadId = new Map();
  const uniquePhones = new Set();

  for (const lead of leads) {
    const normalized = normalizeWhatsappPhone(lead.phone, config.defaultCountryCode);
    if (normalized) {
      phoneByLeadId.set(lead._id.toString(), normalized);
      uniquePhones.add(normalized);
    }
  }

  const statuses = {};
  if (uniquePhones.size === 0) {
    return { cooldownHours, maxTemplatesPer24h: MAX_FALLBACK_TEMPLATES, statuses };
  }

  const cutoff = new Date(Date.now() - cooldownHours * 60 * 60 * 1000);
  const recentJobs = await db
    .collection(WHATSAPP_JOBS_COLLECTION)
    .find({
      toPhone: { $in: Array.from(uniquePhones) },
      $or: [
        { status: 'completed', 'succeededTemplate.attemptedAt': { $gte: cutoff } },
        { status: 'completed', updatedAt: { $gte: cutoff } },
        { status: { $in: ['scheduled', 'processing'] }, createdAt: { $gte: cutoff } },
      ],
    })
    .sort({ updatedAt: -1, createdAt: -1 })
    .toArray();

  const summaryByPhone = new Map();
  for (const job of recentJobs) {
    let summary = summaryByPhone.get(job.toPhone);
    if (!summary) {
      summary = {
        latestJob: job,
        activePendingJob: null,
        sentTemplates: [],
        sentKeys: new Set(),
        fallbackSentCount24h: 0,
        sentCount24h: 0,
      };
      summaryByPhone.set(job.toPhone, summary);
    }

    if (job.status === 'scheduled' || job.status === 'processing') {
      if (!summary.activePendingJob) summary.activePendingJob = job;
      continue;
    }

    if (job.status === 'completed') {
      summary.sentCount24h++;
      if (job.mode !== 'manual_single') {
        summary.fallbackSentCount24h++;
      }
      const tplInfo = extractSucceededTemplate(job);
      if (tplInfo?.name) {
        const key = makeWhatsappTemplateKey(tplInfo.name, tplInfo.language);
        if (!summary.sentKeys.has(key)) {
          summary.sentKeys.add(key);
          summary.sentTemplates.push({
            name: tplInfo.name,
            language: tplInfo.language,
            key,
            sentAt: tplInfo.attemptedAt,
            mode: tplInfo.mode,
          });
        }
      }
    }
  }

  const targetKey = templateName ? makeWhatsappTemplateKey(templateName, language || 'en_US') : null;

  for (const [leadId, phone] of phoneByLeadId.entries()) {
    const summary = summaryByPhone.get(phone);
    if (summary && (summary.sentTemplates.length > 0 || summary.activePendingJob)) {
      const latest = summary.latestJob;
      const dispatchedAt = latest.succeededTemplate?.attemptedAt || latest.updatedAt || latest.createdAt;
      const sameTemplateBlocked = targetKey ? summary.sentKeys.has(targetKey) : false;
      statuses[leadId] = {
        inCooldown: targetKey ? sameTemplateBlocked : summary.sentTemplates.length > 0 || Boolean(summary.activePendingJob),
        sameTemplateBlocked,
        normalizedPhone: phone,
        lastJobId: latest._id.toString(),
        lastStatus: latest.status,
        lastDispatchedAt: dispatchedAt,
        expiresAt: new Date(new Date(dispatchedAt).getTime() + cooldownHours * 60 * 60 * 1000),
        sentCount24h: summary.sentCount24h,
        fallbackSentCount24h: summary.fallbackSentCount24h,
        hasActivePendingJob: Boolean(summary.activePendingJob),
        sentTemplates: summary.sentTemplates,
      };
    }
  }

  return { cooldownHours, maxTemplatesPer24h: MAX_FALLBACK_TEMPLATES, statuses };
}
