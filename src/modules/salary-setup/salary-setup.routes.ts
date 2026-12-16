import { Router } from 'express';
import { requireAuth } from '../../middlewares/auth.middleware';
import { SalarySetupController } from './salary-setup.controller';

/** Admin-only; the service checks that on every call. One row or many per save. */
export const createSalarySetupRouter = (controller: SalarySetupController): Router => {
  const router = Router();
  router.use(requireAuth);

  router.get('/', controller.list);
  router.post('/', controller.save);

  return router;
};
