import { Router } from 'express';
import {
  getWhatsappConfig,
  updateWhatsappConfig,
  getWhatsappTemplates,
  getWhatsappTemplateByNameAndLanguage,
  previewWhatsappTemplateController,
  sendManualWhatsappController,
  checkWhatsappCooldownController,
  getWhatsappDispatchJobs,
  triggerProcessWhatsappQueue,
  cancelWhatsappJob,
} from '../controllers/whatsapp.controller.js';
import { authenticateAdmin } from '../middleware/auth.js';
import { requireAnyPermission } from '../middleware/rbac.js';

const router = Router();

router.use(authenticateAdmin);

router.get('/config',     requireAnyPermission(['whatsapp.read', 'leads.read', 'settings.read']), getWhatsappConfig);
router.put('/config',     requireAnyPermission(['whatsapp.manage', 'leads.manage', 'settings.update']), updateWhatsappConfig);

router.get('/templates',                             requireAnyPermission(['whatsapp.read', 'leads.read']), getWhatsappTemplates);
router.get('/templates/:name/:language',             requireAnyPermission(['whatsapp.read', 'leads.read']), getWhatsappTemplateByNameAndLanguage);
router.post('/templates/:name/:language/preview',    requireAnyPermission(['whatsapp.read', 'leads.read']), previewWhatsappTemplateController);

router.post('/send-manual',    requireAnyPermission(['whatsapp.send', 'leads.manage']), sendManualWhatsappController);
router.post('/check-cooldown', requireAnyPermission(['whatsapp.read', 'leads.read']), checkWhatsappCooldownController);

router.get('/jobs',             requireAnyPermission(['whatsapp.read', 'leads.read']), getWhatsappDispatchJobs);
router.post('/jobs/process',    requireAnyPermission(['whatsapp.manage', 'leads.manage']), triggerProcessWhatsappQueue);
router.post('/jobs/:id/cancel', requireAnyPermission(['whatsapp.manage', 'leads.manage']), cancelWhatsappJob);

export default router;
