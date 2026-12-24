import { IClock } from '../../shared/clock';
import { compensationForMonth, compensationOn } from './compensation.domain';
import { ICompensationRepository } from './compensation.repository.interface';
import { ICompensationService } from './compensation.service.interface';
import { CompensationRecord } from './compensation.model';

/**
 * What someone is paid.
 *
 * Deliberately thin: it reads the history and applies one rule. The rule lives
 * in the domain so it can be tested without a database, and so the Salary page
 * resolves "current pay" exactly the same way rather than writing its own
 * ORDER BY and drifting.
 */
export class CompensationService implements ICompensationService {
  constructor(
    private readonly compensationRepository: ICompensationRepository,
    private readonly clock: IClock,
  ) {}

  async getCurrentForMany(employeeIds: number[]): Promise<Map<number, CompensationRecord>> {
    return this.getOnDateForMany(employeeIds, await this.clock.today());
  }

  async getOnDateForMany(employeeIds: number[], today: string): Promise<Map<number, CompensationRecord>> {
    const histories = await this.compensationRepository.findHistoryForMany(employeeIds);

    const current = new Map<number, CompensationRecord>();
    for (const [employeeId, history] of histories) {
      // The same tested rule as the single case — a revision dated in the
      // future has not taken effect, however many people are being read.
      const applies = compensationOn(history, today);
      if (applies) current.set(employeeId, applies);
    }
    return current;
  }

  getHistoryForMany(employeeIds: number[]): Promise<Map<number, CompensationRecord[]>> {
    return this.compensationRepository.findHistoryForMany(employeeIds);
  }

  async getForMonth(
    employeeId: number,
    month: string,
  ): Promise<{ applies: CompensationRecord | null; history: CompensationRecord[] }> {
    const history = await this.compensationRepository.findHistory(employeeId);
    return { applies: compensationForMonth(history, month, await this.clock.today()), history };
  }

  async getCurrent(employeeId: number): Promise<CompensationRecord | null> {
    const history = await this.compensationRepository.findHistory(employeeId);
    // The database's day. A revision dated tomorrow must not surface today, and
    // this process's clock is not the one the dates were written against.
    return compensationOn(history, await this.clock.today());
  }
  async recordRevision(
    record: Omit<CompensationRecord, 'id' | 'createdAt'>,
    createdBy: number,
  ): Promise<CompensationRecord> {
    return this.compensationRepository.addRevision(record, createdBy);
  }
}
