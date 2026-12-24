import { Router } from 'express';
import { requireAuth } from '../../middlewares/auth.middleware';
import { SalarySetupController } from './salary-setup.controller';

/** Admin-only; the service checks that on every call. One row or many per save. */
export const createSalarySetupRouter = (controller: SalarySetupController): Router => {
  const router = Router();
  router.use(requireAuth);

  router.get('/', controller.list);
  router.post('/', controller.save);
  router.get('/appraisals', controller.listAppraisals);
  router.post('/appraisals', controller.saveAppraisal);
  router.get('/pan-status', controller.listPanStatuses);
  router.post('/pan-status', controller.savePanStatuses);

  return router;
};
