import { Router } from 'express';
import { handleInboundEmailWebhook } from '../controllers/inboundEmail.controller.js';
import { handleWhatsappQueueWebhook } from '../controllers/whatsapp.controller.js';

const router = Router();

/**
 * Inbound Email Webhook
 * Receives incoming email payloads from Cloudflare Email Routing workers, AWS SES SNS, SendGrid, etc.
 * Authenticated via secret token or signature in headers/query params.
 */
router.post('/inbound-email', handleInboundEmailWebhook);

/**
 * WhatsApp 3-Template Fallback Queue Worker Webhook (for external cron / Vercel Cron)
 */
router.get('/whatsapp-dispatch-worker', handleWhatsappQueueWebhook);
router.post('/whatsapp-dispatch-worker', handleWhatsappQueueWebhook);

export default router;

