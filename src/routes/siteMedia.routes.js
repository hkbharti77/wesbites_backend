import { Router } from 'express';
import {
  getPublicSiteMedia,
  downloadResume,
  viewResume,
  getAdminSiteMedia,
  updateSiteMedia,
  getPortfolioUploadSignature,
  completePortfolioUpload,
  uploadResume,
  uploadVideo,
} from '../controllers/siteMedia.controller.js';
import { authenticateAdmin } from '../middleware/auth.js';
import { requirePermission, requireAnyPermission } from '../middleware/rbac.js';

export const publicSiteMediaRoutes = Router();

// Public media retrieval & direct document delivery
publicSiteMediaRoutes.get('/portfolio', getPublicSiteMedia);
publicSiteMediaRoutes.get('/site-media', getPublicSiteMedia);
publicSiteMediaRoutes.get('/resume/download', downloadResume);
publicSiteMediaRoutes.get('/resume/view', viewResume);

export const adminSiteMediaRoutes = Router();

// Protected admin operations
adminSiteMediaRoutes.use(authenticateAdmin);

adminSiteMediaRoutes.get('/', requireAnyPermission(['media.read', 'settings.read']), getAdminSiteMedia);
adminSiteMediaRoutes.put('/', requireAnyPermission(['media.upload', 'settings.update']), updateSiteMedia);
adminSiteMediaRoutes.post('/signature', requirePermission('media.upload'), getPortfolioUploadSignature);
adminSiteMediaRoutes.post('/complete-upload', requirePermission('media.upload'), completePortfolioUpload);
adminSiteMediaRoutes.post('/upload-resume', requirePermission('media.upload'), uploadResume);
adminSiteMediaRoutes.post('/upload-video', requirePermission('media.upload'), uploadVideo);

export default {
  public: publicSiteMediaRoutes,
  admin: adminSiteMediaRoutes,
};
