import { Router } from 'express';
import { ProfileController } from './profile.controller';
import { requireAuth } from '../../middlewares/auth.middleware';

/**
 * My page — Individual tier. `/me` is always your own record, scoped by the
 * session. `/:id` serves the same page for someone else and is authorised in the
 * service against the reporting tree or admin tier.
 */
export const createProfileRouter = (controller: ProfileController): Router => {
  const router = Router();

  router.use(requireAuth);

  router.get('/me', controller.getMine);
  router.post('/me/documents', controller.saveDocument);
  router.get('/me/documents/:key/file', controller.downloadDocument);
  router.delete('/me/documents/:key', controller.deleteDocument);
  router.post('/me/compensation', controller.updateCompensation);
  router.post('/me/personal-details', controller.updatePersonalDetails);
  router.get('/me/home-location', controller.getHomeLocationStatus);

  router.get('/:id', controller.getOne);
  router.post('/:id/documents', controller.saveDocument);
  router.get('/:id/documents/:key/file', controller.downloadDocument);
  router.delete('/:id/documents/:key', controller.deleteDocument);

  // Admin lifecycle & exit endpoints
  router.post('/:id/toggle-login', controller.toggleLogin);
  router.post('/:id/employment-type', controller.updateEmploymentType);
  router.post('/:id/work-mode', controller.updateWorkMode);
  router.get('/:id/locations', controller.getLocations);
  router.put('/:id/locations', controller.saveLocations);
  router.post('/:id/personal-details', controller.updatePersonalDetails);
  router.post('/:id/dismiss', controller.dismissEmployee);
  router.post('/:id/rejoin', controller.rejoinEmployee);
  router.post('/:id/toggle-salary', controller.toggleSalary);
  router.delete('/:id', controller.deleteEmployee);
  router.post('/:id/compensation', controller.updateCompensation);

  return router;
};
