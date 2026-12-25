import { Router } from 'express';
import { requireAuth } from '../../middlewares/auth.middleware';
import { BankAccountController } from './bank-account.controller';

/**
 * `/me…` is for any signed-in employee (their own account only). Everything
 * else is admin-only; the service checks that on every call. Admin codes come
 * from POST /payouts/request-otp, employee codes from POST /me/request-otp.
 * The fixed paths come before `/:employeeId` so they are not read as an id.
 */
export const createBankAccountRouter = (controller: BankAccountController): Router => {
  const router = Router();
  router.use(requireAuth);

  router.get('/me', controller.getMine);
  router.post('/me/request-otp', controller.requestMyOtp);
  router.post('/me/requests', controller.submitMine);
  router.post('/me/requests/:requestId/cancel', controller.cancelMine);

  router.get('/requests', controller.listRequests);
  router.get('/requests/awaiting-me', controller.countAwaitingMe);
  router.post('/requests/:requestId/approve', controller.approveRequest);
  router.post('/requests/:requestId/reject', controller.rejectRequest);
  router.post('/requests/:requestId/cancel', controller.cancelRequest);

  router.get('/:employeeId', controller.get);
  router.put('/:employeeId', controller.change);
  router.post('/:employeeId/approve', controller.approve);
  router.post('/:employeeId/reveal', controller.reveal);

  return router;
};
