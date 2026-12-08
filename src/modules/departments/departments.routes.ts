import { Router } from 'express';
import { requireAuth } from '../../middlewares/auth.middleware';
import { DepartmentsController } from './departments.controller';

export const createDepartmentsRouter = (controller: DepartmentsController): Router => {
  const router = Router();

  router.use(requireAuth);

  router.get('/', controller.getAll);
  router.get('/roles', controller.getAllRoles);
  router.get('/:id', controller.getById);
  router.post('/', controller.create);
  router.put('/:id', controller.update);
  router.post('/:id/reassign', controller.reassign);
  router.delete('/:id', controller.delete);

  return router;
};
