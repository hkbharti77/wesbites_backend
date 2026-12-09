import { getDb } from '../db/connection.js';

export const WHATSAPP_SETTINGS_ID = 'whatsapp_automation';
export const DEFAULT_WHATSAPP_API_BASE_URL = 'https://api.gyanvaniai.com/api/v1/external/whatsapp';
export const DEFAULT_RETRY_GAP_MINUTES = 10;
export const DEFAULT_COOLDOWN_HOURS = 24;
export const MAX_FALLBACK_TEMPLATES = 3;

const SUPPORTED_LEAD_SOURCES = new Set([
  'lead.name',
  'lead.firstName',
  'lead.email',
  'lead.phone',
  'lead.company',
  'lead.subject',
  'lead.message',
  'lead.channel',
  'lead.source',
  'lead.referenceId',
  'static',
]);

/**
 * Masks an API key for safe display in the admin UI (never leaks the raw secret).
 */
export function maskApiKey(key) {
  if (!key || typeof key !== 'string') return '';
  const trimmed = key.trim();
  if (trimmed.length <= 12) return '••••••••';
  return `${trimmed.slice(0, 8)}••••••••${trimmed.slice(-4)}`;
}

/**
 * Normalizes a phone number into E.164 format (e.g. +919876543210).
 * Returns null when the input does not contain a valid phone number.
 */
export function normalizeWhatsappPhone(rawPhone, defaultCountryCode = '+91') {
  if (!rawPhone || typeof rawPhone !== 'string') return null;

  const trimmed = rawPhone.trim();
  if (!trimmed) return null;

  let cleaned = trimmed.replace(/[\s().-]+/g, '');
  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  }

  const normalizedCc = String(defaultCountryCode || '+91').trim();
  const ccDigits = normalizedCc.replace(/\D/g, '') || '91';

  let e164 = '';
  if (cleaned.startsWith('+')) {
    e164 = `+${cleaned.slice(1).replace(/\D/g, '')}`;
  } else {
    const digitsOnly = cleaned.replace(/\D/g, '');
    if (!digitsOnly) return null;

    if (digitsOnly.length === 10) {
      e164 = `+${ccDigits}${digitsOnly}`;
    } else if (digitsOnly.length === 11 && digitsOnly.startsWith('0')) {
      e164 = `+${ccDigits}${digitsOnly.slice(1)}`;
    } else if (digitsOnly.length >= 11 && digitsOnly.length <= 15) {
      e164 = `+${digitsOnly}`;
    } else {
      return null;
    }
  }

  if (!/^\+[1-9]\d{6,14}$/.test(e164)) {
    return null;
  }
  return e164;
}

/**
 * Sanitizes a single template slot configuration.
 */
export function sanitizeTemplateSlot(slotData, slotNumber) {
  if (!slotData || typeof slotData !== 'object') {
    return {
      slot: slotNumber,
      enabled: false,
      name: '',
      language: '',
      variableMappings: {},
      cachedSummary: null,
    };
  }

  const name = typeof slotData.name === 'string' ? slotData.name.trim() : '';
  const language = typeof slotData.language === 'string' ? slotData.language.trim() : '';
  const rawMappings = slotData.variableMappings && typeof slotData.variableMappings === 'object'
    ? slotData.variableMappings
    : {};

  const variableMappings = {};
  for (const [key, val] of Object.entries(rawMappings)) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) continue;

    if (typeof val === 'string') {
      variableMappings[cleanKey] = {
        source: 'static',
        staticValue: val,
        fallbackValue: '',
      };
    } else if (val && typeof val === 'object') {
      const source = SUPPORTED_LEAD_SOURCES.has(val.source) ? val.source : 'static';
      variableMappings[cleanKey] = {
        source,
        staticValue: typeof val.staticValue === 'string' ? val.staticValue : '',
        fallbackValue: typeof val.fallbackValue === 'string' ? val.fallbackValue : '',
      };
    }
  }

  return {
    slot: slotNumber,
    enabled: slotData.enabled !== false && Boolean(name && language),
    name,
    language,
    variableMappings,
    cachedSummary: slotData.cachedSummary && typeof slotData.cachedSummary === 'object'
      ? {
          category: slotData.cachedSummary.category || null,
          status: slotData.cachedSummary.status || null,
          headerFormat: slotData.cachedSummary.headerFormat || null,
          bodyText: slotData.cachedSummary.bodyText || '',
          fields: Array.isArray(slotData.cachedSummary.fields) ? slotData.cachedSummary.fields : [],
          unsupportedReason: slotData.cachedSummary.unsupportedReason || null,
        }
      : null,
  };
}

/**
 * Reads stored WhatsApp configuration from MongoDB merged with environment defaults.
 */
export async function getEffectiveWhatsappConfig() {
  const db = getDb();
  const doc = await db.collection('site_settings').findOne({ _id: WHATSAPP_SETTINGS_ID });

  const envUrl = (process.env.GYANVANIAI_WHATSAPP_API_URL || '').trim().replace(/\/+$/, '');
  const envKey = (process.env.GYANVANIAI_WHATSAPP_API_KEY || '').trim();

  const dbUrl = (doc?.apiBaseUrl || '').trim().replace(/\/+$/, '');
  const dbKey = (doc?.apiKey || '').trim();

  const rawSlots = Array.isArray(doc?.templates) ? doc.templates : [];
  const templates = [1, 2, 3].map((slotNum, idx) => sanitizeTemplateSlot(rawSlots[idx], slotNum));

  const retryGapMinutesRaw = Number(doc?.retryGapMinutes ?? process.env.WHATSAPP_RETRY_GAP_MINUTES ?? DEFAULT_RETRY_GAP_MINUTES);
  const retryGapMinutes = Number.isFinite(retryGapMinutesRaw) && retryGapMinutesRaw >= 1
    ? Math.min(1440, retryGapMinutesRaw)
    : DEFAULT_RETRY_GAP_MINUTES;

  const cooldownHoursRaw = Number(doc?.cooldownHours ?? process.env.WHATSAPP_COOLDOWN_HOURS ?? DEFAULT_COOLDOWN_HOURS);
  const cooldownHours = Number.isFinite(cooldownHoursRaw) && cooldownHoursRaw >= 0
    ? Math.min(720, cooldownHoursRaw)
    : DEFAULT_COOLDOWN_HOURS;

  return {
    enabled: Boolean(doc?.enabled),
    apiBaseUrl: dbUrl || envUrl || DEFAULT_WHATSAPP_API_BASE_URL,
    apiKey: dbKey || envKey,
    apiKeySource: dbKey ? 'database' : (envKey ? 'env' : 'none'),
    hasCustomApiKey: Boolean(dbKey),
    defaultCountryCode: (doc?.defaultCountryCode || '+91').trim(),
    retryGapMinutes,
    cooldownHours,
    channelScope: ['all', 'crm', 'portfolio'].includes(doc?.channelScope) ? doc.channelScope : 'all',
    templates,
    updatedAt: doc?.updatedAt || null,
    updatedBy: doc?.updatedBy || null,
  };
}

/**
 * Returns admin-safe settings representation with masked API key.
 */
export async function getAdminWhatsappSettings() {
  const config = await getEffectiveWhatsappConfig();
  return {
    enabled: config.enabled,
    apiBaseUrl: config.apiBaseUrl,
    hasApiKey: Boolean(config.apiKey),
    apiKeyMasked: maskApiKey(config.apiKey),
    apiKeySource: config.apiKeySource,
    hasCustomApiKey: config.hasCustomApiKey,
    defaultCountryCode: config.defaultCountryCode,
    retryGapMinutes: config.retryGapMinutes,
    cooldownHours: config.cooldownHours,
    channelScope: config.channelScope,
    templates: config.templates,
    updatedAt: config.updatedAt,
    updatedBy: config.updatedBy,
  };
}

/**
 * Persists WhatsApp automation configuration in MongoDB.
 */
export async function saveWhatsappSettings(payload = {}, actorEmail = 'admin') {
  const db = getDb();
  const existing = await db.collection('site_settings').findOne({ _id: WHATSAPP_SETTINGS_ID });

  const incomingSlots = Array.isArray(payload.templates) ? payload.templates.slice(0, MAX_FALLBACK_TEMPLATES) : [];
  const templates = [1, 2, 3].map((slotNum, idx) => sanitizeTemplateSlot(incomingSlots[idx], slotNum));

  const retryGapNum = Number(payload.retryGapMinutes ?? existing?.retryGapMinutes ?? DEFAULT_RETRY_GAP_MINUTES);
  const retryGapMinutes = Number.isFinite(retryGapNum) && retryGapNum >= 1 ? Math.min(1440, retryGapNum) : DEFAULT_RETRY_GAP_MINUTES;

  const cooldownNum = Number(payload.cooldownHours ?? existing?.cooldownHours ?? DEFAULT_COOLDOWN_HOURS);
  const cooldownHours = Number.isFinite(cooldownNum) && cooldownNum >= 0 ? Math.min(720, cooldownNum) : DEFAULT_COOLDOWN_HOURS;

  const updateFields = {
    enabled: Boolean(payload.enabled),
    apiBaseUrl: typeof payload.apiBaseUrl === 'string' && payload.apiBaseUrl.trim()
      ? payload.apiBaseUrl.trim().replace(/\/+$/, '')
      : (existing?.apiBaseUrl || ''),
    defaultCountryCode: typeof payload.defaultCountryCode === 'string' && payload.defaultCountryCode.trim()
      ? payload.defaultCountryCode.trim()
      : (existing?.defaultCountryCode || '+91'),
    retryGapMinutes,
    cooldownHours,
    channelScope: ['all', 'crm', 'portfolio'].includes(payload.channelScope)
      ? payload.channelScope
      : (existing?.channelScope || 'all'),
    templates,
    updatedAt: new Date(),
    updatedBy: actorEmail,
  };

  if (payload.clearCustomApiKey === true) {
    updateFields.apiKey = '';
  } else if (typeof payload.apiKey === 'string' && payload.apiKey.trim() && !payload.apiKey.includes('••••')) {
    updateFields.apiKey = payload.apiKey.trim();
  } else if (existing?.apiKey) {
    updateFields.apiKey = existing.apiKey;
  }

  await db.collection('site_settings').updateOne(
    { _id: WHATSAPP_SETTINGS_ID },
    {
      $set: updateFields,
      $setOnInsert: { createdAt: new Date() },
    },
    { upsert: true }
  );

  return getAdminWhatsappSettings();
}

/**
 * Resolves template placeholder values from a lead record and variable mappings.
 * Supports structured mappings ({ source, staticValue, fallbackValue }) and {{lead.*}} interpolation.
 */
export function resolveTemplateValues(templateConfig = {}, lead = {}, extraOverrides = {}) {
  const mappings = templateConfig?.variableMappings && typeof templateConfig.variableMappings === 'object'
    ? templateConfig.variableMappings
    : {};

  const leadName = (lead?.name || '').trim();
  const firstName = leadName ? leadName.split(/\s+/)[0] : '';
  const refId = lead?._id ? String(lead._id).slice(-6).toUpperCase() : 'LEAD';

  const leadFieldValues = {
    'lead.name': leadName,
    'lead.firstName': firstName,
    'lead.email': (lead?.email || '').trim(),
    'lead.phone': (lead?.phone || '').trim(),
    'lead.company': (lead?.company || '').trim(),
    'lead.subject': (lead?.subject || '').trim(),
    'lead.message': (lead?.message || '').trim().slice(0, 120),
    'lead.channel': lead?.channel === 'portfolio' ? 'Portfolio' : 'GyanVaniAi',
    'lead.source': (lead?.source || 'Website').trim(),
    'lead.referenceId': refId,
  };

  const interpolate = (rawText) => {
    if (typeof rawText !== 'string') return '';
    return rawText.replace(/\{\{\s*(lead\.[a-zA-Z0-9_]+)\s*\}\}/g, (_, token) => {
      return leadFieldValues[token] || '';
    });
  };

  const resolved = {};

  for (const [key, spec] of Object.entries(mappings)) {
    let val = '';
    if (typeof spec === 'string') {
      val = interpolate(spec).trim();
    } else if (spec && typeof spec === 'object') {
      if (spec.source === 'static') {
        val = interpolate(spec.staticValue || '').trim();
      } else {
        val = (leadFieldValues[spec.source] || '').trim();
      }
      if (!val && typeof spec.fallbackValue === 'string' && spec.fallbackValue.trim()) {
        val = interpolate(spec.fallbackValue).trim();
      }
    }

    if (val !== '') {
      resolved[key] = val;
    }
  }

  // Merge explicit overrides (e.g. from manual send modal)
  if (extraOverrides && typeof extraOverrides === 'object') {
    for (const [key, val] of Object.entries(extraOverrides)) {
      if (typeof val === 'string' && val.trim() !== '') {
        resolved[key] = interpolate(val).trim();
      }
    }
  }

  return resolved;
}

/**
 * Extracts fallback {{1}}, {{2}} placeholders directly from Meta template components
 * when the external detail endpoint rejects unsupported components (e.g. FLOW buttons).
 */
export function extractFallbackFieldsFromComponents(components = []) {
  const fields = [];
  if (!Array.isArray(components)) return fields;

  for (const comp of components) {
    if (!comp || typeof comp !== 'object') continue;
    const type = String(comp.type || '').toUpperCase();

    if (type === 'HEADER') {
      const format = String(comp.format || 'TEXT').toUpperCase();
      if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(format)) {
        fields.push({
          key: 'header.mediaUrl',
          type: 'https-url',
          required: true,
          example: comp.example?.header_handle?.[0] || '',
        });
      } else if (format === 'TEXT' && typeof comp.text === 'string') {
        const matches = [...comp.text.matchAll(/\{\{(\d+)\}\}/g)];
        for (const m of matches) {
          fields.push({
            key: `header.${m[1]}`,
            type: 'text',
            required: true,
            example: comp.example?.header_text?.[Number(m[1]) - 1] || '',
          });
        }
      }
    }

    if (type === 'BODY' && typeof comp.text === 'string') {
      const seen = new Set();
      const matches = [...comp.text.matchAll(/\{\{(\d+)\}\}/g)];
      const exampleRow = Array.isArray(comp.example?.body_text?.[0]) ? comp.example.body_text[0] : [];
      for (const m of matches) {
        const idx = m[1];
        if (seen.has(idx)) continue;
        seen.add(idx);
        fields.push({
          key: `body.${idx}`,
          type: 'text',
          required: true,
          example: exampleRow[Number(idx) - 1] || '',
        });
      }
    }

    if (type === 'BUTTONS' && Array.isArray(comp.buttons)) {
      comp.buttons.forEach((btn, idx) => {
        if (btn?.type === 'URL' && typeof btn.url === 'string' && btn.url.includes('{{')) {
          fields.push({
            key: `button.${idx}`,
            type: 'url-suffix',
            required: true,
            example: btn.example?.[0] || '',
          });
        }
      });
    }
  }

  return fields;
}

/**
 * Low-level HTTP client for GyanVaniAI External WhatsApp Templates API.
 */
async function externalWhatsappRequest(path, { method = 'GET', body = null, configOverride = null } = {}) {
  const config = configOverride || (await getEffectiveWhatsappConfig());

  if (!config.apiKey) {
    return {
      ok: false,
      status: 400,
      code: 'WHATSAPP_API_KEY_MISSING',
      error: 'WhatsApp API key (X-Template-Key) is not configured.',
      traceId: null,
      data: null,
    };
  }

  const baseUrl = (config.apiBaseUrl || DEFAULT_WHATSAPP_API_BASE_URL).replace(/\/+$/, '');
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const url = `${baseUrl}${cleanPath}`;

  const headers = {
    'X-Template-Key': config.apiKey,
    Accept: 'application/json',
  };
  if (body !== null) {
    headers['Content-Type'] = 'application/json';
  }

  try {
    const response = await fetch(url, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });

    const contentType = response.headers.get('content-type') || '';
    let data = null;
    if (contentType.includes('application/json')) {
      data = await response.json().catch(() => null);
    } else {
      const text = await response.text().catch(() => '');
      try {
        data = JSON.parse(text);
      } catch {
        data = { rawText: text };
      }
    }

    const explicitFailure =
      !response.ok ||
      data?.success === false ||
      (data?.status && Number(data.status) >= 400);

    if (explicitFailure) {
      let errMsg =
        data?.message ||
        data?.error?.message ||
        (typeof data?.error === 'string' ? data.error : null) ||
        data?.rawText ||
        `WhatsApp API responded with HTTP ${response.status}`;

      if (String(errMsg).includes('Unsupported button type FLOW')) {
        errMsg =
          'Unsupported button type FLOW — The external WhatsApp API (api.gyanvaniai.com) does not support templates with Meta FLOW buttons yet. Choose a compatible non-FLOW template or remove the FLOW button in your WhatsApp template manager.';
      }

      return {
        ok: false,
        status: response.status || Number(data?.status) || 500,
        code: 'WHATSAPP_API_ERROR',
        error: String(errMsg).slice(0, 500),
        traceId: data?.traceId || null,
        data,
      };
    }

    return {
      ok: true,
      status: response.status,
      data,
    };
  } catch (err) {
    return {
      ok: false,
      status: 503,
      code: err?.name === 'TimeoutError' ? 'WHATSAPP_API_TIMEOUT' : 'WHATSAPP_NETWORK_ERROR',
      error: err?.message || 'Failed to connect to GyanVaniAI WhatsApp API.',
      traceId: null,
      data: null,
    };
  }
}

function enrichTemplateCompatibility(template) {
  if (!template || typeof template !== 'object') return template;
  const components = Array.isArray(template.components) ? template.components : [];
  const buttonsComp = components.find((c) => String(c?.type || '').toUpperCase() === 'BUTTONS');
  const buttons = Array.isArray(buttonsComp?.buttons) ? buttonsComp.buttons : [];
  const hasFlowButton = buttons.some((b) => String(b?.type || '').toUpperCase() === 'FLOW');

  return {
    ...template,
    hasFlowButton,
    isSupportedByExternalApi: !hasFlowButton,
    unsupportedReason: hasFlowButton
      ? 'Contains a WhatsApp FLOW button, which api.gyanvaniai.com external API rejects with "Unsupported button type FLOW".'
      : null,
  };
}

/**
 * Endpoint 1: GET /templates
 * Lists all available WhatsApp templates (paginates nextCursor when fetchAll=true).
 */
export async function listWhatsappTemplates({ cursor = null, fetchAll = true } = {}) {
  const config = await getEffectiveWhatsappConfig();

  if (!fetchAll || cursor) {
    const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    const res = await externalWhatsappRequest(`/templates${qs}`, { method: 'GET', configOverride: config });
    if (!res.ok) return res;
    return {
      ok: true,
      templates: (res.data?.templates || []).map(enrichTemplateCompatibility),
      nextCursor: res.data?.nextCursor || null,
    };
  }

  const allTemplates = [];
  let currentCursor = null;
  let pages = 0;

  do {
    const qs = currentCursor ? `?cursor=${encodeURIComponent(currentCursor)}` : '';
    const res = await externalWhatsappRequest(`/templates${qs}`, { method: 'GET', configOverride: config });
    if (!res.ok) {
      return res;
    }
    const batch = Array.isArray(res.data?.templates) ? res.data.templates : [];
    allTemplates.push(...batch.map(enrichTemplateCompatibility));
    currentCursor = res.data?.nextCursor || null;
    pages++;
  } while (currentCursor && pages < 20);

  return {
    ok: true,
    templates: allTemplates,
    nextCursor: currentCursor,
  };
}

/**
 * Endpoint 2: GET /templates/:name/:language
 * Gets single template details and field metadata.
 */
export async function getWhatsappTemplateDetails(name, language) {
  if (!name || !language) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_TEMPLATE_REF',
      error: 'Template name and language are required.',
    };
  }

  const path = `/templates/${encodeURIComponent(name)}/${encodeURIComponent(language)}`;
  const res = await externalWhatsappRequest(path, { method: 'GET' });
  if (!res.ok) {
    return {
      ...res,
      unsupported: res.status === 400,
    };
  }

  return {
    ok: true,
    template: res.data?.template || null,
    fields: Array.isArray(res.data?.fields) ? res.data.fields : [],
  };
}

/**
 * Endpoint 3: POST /templates/:name/:language/preview
 * Renders template components with provided variable values.
 */
export async function previewWhatsappTemplate(name, language, values = {}) {
  if (!name || !language) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_TEMPLATE_REF',
      error: 'Template name and language are required.',
    };
  }

  const path = `/templates/${encodeURIComponent(name)}/${encodeURIComponent(language)}/preview`;
  const res = await externalWhatsappRequest(path, {
    method: 'POST',
    body: { values: values && typeof values === 'object' ? values : {} },
  });

  if (!res.ok) return res;

  const components = Array.isArray(res.data)
    ? res.data
    : (Array.isArray(res.data?.components) ? res.data.components : []);

  return {
    ok: true,
    components,
    raw: res.data,
  };
}

/**
 * Endpoint 4: POST /templates/:name/:language/send
 * Dispatches a WhatsApp template message to an E.164 recipient phone number.
 */
export async function sendWhatsappTemplate(name, language, to, values = {}, configOverride = null) {
  if (!name || !language) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_TEMPLATE_REF',
      error: 'Template name and language are required.',
      traceId: null,
    };
  }

  const config = configOverride || (await getEffectiveWhatsappConfig());
  const normalizedPhone = normalizeWhatsappPhone(to, config.defaultCountryCode);

  if (!normalizedPhone) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PHONE',
      error: `Invalid or missing recipient phone number: "${to || ''}"`,
      traceId: null,
    };
  }

  const path = `/templates/${encodeURIComponent(name)}/${encodeURIComponent(language)}/send`;
  const res = await externalWhatsappRequest(path, {
    method: 'POST',
    body: {
      to: normalizedPhone,
      values: values && typeof values === 'object' ? values : {},
    },
    configOverride: config,
  });

  return {
    ...res,
    to: normalizedPhone,
    templateName: name,
    language,
  };
}
