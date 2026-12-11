import { Router } from 'express';
import { requireAuth } from '../../middlewares/auth.middleware';
import { BankAccountController } from './bank-account.controller';

/**
 * Admin-only; the service checks that on every call. The code for change and
 * approve comes from POST /payouts/request-otp (same step-up code as a payout).
 */
export const createBankAccountRouter = (controller: BankAccountController): Router => {
  const router = Router();
  router.use(requireAuth);

  router.get('/:employeeId', controller.get);
  router.put('/:employeeId', controller.change);
  router.post('/:employeeId/approve', controller.approve);
  router.post('/:employeeId/reveal', controller.reveal);

  return router;
};
