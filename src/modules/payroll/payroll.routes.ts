import { Router } from 'express';
import { requireAuth } from '../../middlewares/auth.middleware';
import { PayrollController } from './payroll.controller';

/** Every route is admin-only; PayrollService checks that on each call. Months are YYYY-MM. */
export const createPayrollRouter = (controller: PayrollController): Router => {
  const router = Router();

  router.use(requireAuth);

  router.get('/', controller.getPayrollView);
  router.post('/refresh', controller.refresh);
  // The page as it is today calls this; it now refreshes and saves the month.
  router.post('/calculate', controller.refresh);

  router.post('/:month/close', controller.close);
  router.get('/:month/export/:type', controller.exportCsv);

  router.get('/:employeeId/:month/adjustments', controller.getAdjustments);
  router.put('/:employeeId/:month/adjustments', controller.saveAdjustments);
  router.post('/:employeeId/:month/preview', controller.preview);
  router.post('/:employeeId/:month/hold', controller.hold);
  router.post('/:employeeId/:month/release', controller.release);

  return router;
};
